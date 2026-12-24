import { InlineKeyboard } from "grammy";
import {
  ensureAdminBootstrapped,
  getAdminBankConfig,
  getAdminUserId,
  getDaysRemaining,
  getSubscriptionConfig,
  isSubscriptionExpired,
  listActiveUsers,
  markRenewalReminderSent,
  type SubscriptionConfig,
  type UserProfile,
} from "../db/users";
import type { Env } from "../env";
import {
  buildRenewalTransferMemo,
  buildTelegramQrPhotoUrl,
  buildVietQrUrl,
  type BankConfig,
} from "../invoice/vietqr";
import { formatDateShort, formatVnd, todayInVietnam } from "../utils/format";
import { escapeHtml } from "../utils/security";

export interface RenewalInfo {
  config: SubscriptionConfig;
  adminBank: BankConfig | null;
  memo: string;
  qrUrl: string | null;
  telegramQrPhotoUrl: string | null;
  daysRemaining: number | null;
  isExpired: boolean;
}

export async function getMemberRenewalInfo(params: {
  db: D1Database;
  env: Env;
  user: UserProfile;
  todayVn: string;
}): Promise<RenewalInfo> {
  const [config, adminBank] = await Promise.all([
    getSubscriptionConfig(params.db),
    getAdminBankConfig(params.db, params.env),
  ]);
  const memo = buildRenewalTransferMemo(
    params.user.display_name,
    adminBank,
    params.todayVn,
  );
  const qrUrl = adminBank
    ? buildVietQrUrl({ bank: adminBank, amount: config.feeVnd, memo })
    : null;
  const telegramQrPhotoUrl = adminBank
    ? buildTelegramQrPhotoUrl({ bank: adminBank, amount: config.feeVnd, memo })
    : null;
  return {
    config,
    adminBank,
    memo,
    qrUrl,
    telegramQrPhotoUrl,
    daysRemaining: getDaysRemaining(params.user, params.todayVn),
    isExpired: isSubscriptionExpired(params.user, params.todayVn),
  };
}

export function buildRenewalCaptionHtml(params: {
  user: UserProfile;
  info: RenewalInfo;
  headline?: string;
}): string {
  const { user, info } = params;
  const expiryStr = user.expires_at ? formatDateShort(user.expires_at) : "—";
  let statusLine: string;
  if (info.isExpired) {
    statusLine = `⏳ Gói sử dụng của bạn đã hết hạn (ngày <b>${expiryStr}</b>).`;
  } else if (info.daysRemaining === 0) {
    statusLine = `⏰ Gói sử dụng của bạn sẽ hết hạn vào <b>hôm nay (${expiryStr})</b>.`;
  } else if (info.daysRemaining !== null) {
    statusLine = `📅 Hạn sử dụng hiện tại: còn <b>${info.daysRemaining} ngày</b> (đến <b>${expiryStr}</b>).`;
  } else {
    statusLine = "✅ Tài khoản không giới hạn thời gian sử dụng.";
  }

  const lines: string[] = [
    params.headline ?? "💳 <b>DUY TRÌ SỬ DỤNG SỔ CHI HỘ</b>",
    statusLine,
    "",
    `💰 <b>Mức duy trì:</b> <b>${formatVnd(info.config.feeVnd)}</b> / ${info.config.days} ngày`,
  ];

  if (info.adminBank) {
    lines.push(
      `🏦 <b>Ngân hàng:</b> ${escapeHtml(info.adminBank.bankId)}`,
      `🔢 <b>STK:</b> <code>${escapeHtml(info.adminBank.accountNo)}</code>`,
      `👤 <b>Chủ TK:</b> ${escapeHtml(info.adminBank.accountName)}`,
      `📝 <b>Nội dung CK:</b> <code>${escapeHtml(info.memo)}</code>`,
    );
  }

  lines.push(
    "",
    "Sau khi chuyển khoản, bấm nút <b>✅ Tôi đã chuyển khoản</b> bên dưới để quản trị viên xác nhận và cộng thêm 30 ngày ngay.",
  );

  if (info.isExpired) {
    lines.push(
      "<i>(Bạn vẫn có thể xem sổ cũ và xuất CSV trong Mini App bất cứ lúc nào.)</i>",
    );
  }

  return lines.join("\n");
}

export function buildRenewalKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text("✅ Tôi đã chuyển khoản", "ren:paid");
}

export async function sendTelegramRenewalPrompt(params: {
  env: Env;
  user: UserProfile;
  info: RenewalInfo;
  headline?: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const caption = buildRenewalCaptionHtml({
    user: params.user,
    info: params.info,
    headline: params.headline,
  });
  const replyMarkup = {
    inline_keyboard: [
      [{ text: "✅ Tôi đã chuyển khoản", callback_data: "ren:paid" }],
    ],
  };

  if (params.info.telegramQrPhotoUrl) {
    const res = await fetchImpl(
      `https://api.telegram.org/bot${params.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: params.user.telegram_user_id,
          photo: params.info.telegramQrPhotoUrl,
          caption,
          parse_mode: "HTML",
          reply_markup: replyMarkup,
        }),
      },
    );
    if (res.ok) return true;
  }

  const fallbackRes = await fetchImpl(
    `https://api.telegram.org/bot${params.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: params.user.telegram_user_id,
        text: caption,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      }),
    },
  );
  return fallbackRes.ok;
}

export async function notifyAdminOfRenewalTransfer(params: {
  env: Env;
  member: UserProfile;
  todayVn: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const adminId = getAdminUserId(params.env);
  if (!adminId) return false;

  const fetchImpl = params.fetchImpl ?? fetch;
  const info = await getMemberRenewalInfo({
    db: params.env.DB,
    env: params.env,
    user: params.member,
    todayVn: params.todayVn,
  });
  const handle = params.member.username
    ? ` (@${escapeHtml(params.member.username)})`
    : "";
  const expiryText = params.member.expires_at
    ? formatDateShort(params.member.expires_at)
    : "Chưa có";

  const text = [
    "💸 <b>Thành viên báo đã chuyển khoản duy trì</b>",
    `• Thành viên: <b>${escapeHtml(params.member.display_name)}</b>${handle}`,
    `• ID: <code>${params.member.telegram_user_id}</code>`,
    `• Hạn hiện tại: <code>${expiryText}</code>`,
    `• Số tiền dự kiến: <b>${formatVnd(info.config.feeVnd)}</b> (${info.config.days} ngày)`,
    `• Nội dung CK: <code>${escapeHtml(info.memo)}</code>`,
    "",
    "Kiểm tra biến động số dư rồi bấm duyệt bên dưới:",
  ].join("\n");

  const res = await fetchImpl(
    `https://api.telegram.org/bot${params.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminId,
        text,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: `✅ Duyệt +${info.config.days} ngày`,
                callback_data: `adm:ext:${params.member.telegram_user_id}:${info.config.days}`,
              },
              {
                text: "✅ +90 ngày",
                callback_data: `adm:ext:${params.member.telegram_user_id}:90`,
              },
            ],
            [
              {
                text: "❌ Chưa nhận được",
                callback_data: `adm:rej:${params.member.telegram_user_id}`,
              },
            ],
          ],
        },
      }),
    },
  );
  return res.ok;
}

export async function notifyMemberSubscriptionExtended(params: {
  env: Env;
  member: UserProfile;
  daysAdded: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const expiryText = params.member.expires_at
    ? formatDateShort(params.member.expires_at)
    : "—";
  const miniAppUrl = params.env.WORKER_URL?.trim();
  const res = await fetchImpl(
    `https://api.telegram.org/bot${params.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: params.member.telegram_user_id,
        text: [
          `🎉 <b>Đã cộng thêm ${params.daysAdded} ngày sử dụng!</b>`,
          `📅 Hạn sử dụng mới của bạn: đến hết ngày <b>${expiryText}</b>.`,
          "Cảm ơn bạn đã tiếp tục đồng hành cùng Sổ Chi Hộ!",
        ].join("\n"),
        parse_mode: "HTML",
        ...(miniAppUrl && miniAppUrl.startsWith("https://")
          ? {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "📱 Mở Sổ Mini App",
                      web_app: { url: miniAppUrl },
                    },
                  ],
                ],
              },
            }
          : {}),
      }),
    },
  );
  return res.ok;
}

/**
 * Daily cron job: send renewal reminders with VietQR to active members
 * who have 3 days remaining or expire today (once per day max).
 */
export async function sendDailyRenewalReminders(
  env: Env,
  options: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; remindedCount: number }> {
  const now = options.now ?? new Date();
  const todayVn = todayInVietnam(now);
  await ensureAdminBootstrapped(env.DB, env, now.toISOString());

  const users = await listActiveUsers(env.DB);
  let remindedCount = 0;

  for (const user of users) {
    if (user.role === "admin" || user.plan === "lifetime" || !user.expires_at) {
      continue;
    }
    if (user.last_reminder_date === todayVn) {
      continue;
    }
    const daysLeft = getDaysRemaining(user, todayVn);
    if (daysLeft !== 3 && daysLeft !== 0) {
      continue;
    }

    const info = await getMemberRenewalInfo({
      db: env.DB,
      env,
      user,
      todayVn,
    });
    const headline =
      daysLeft === 0
        ? "⏰ <b>THÔNG BÁO: HÔM NAY LÀ NGÀY CUỐI GÓI SỬ DỤNG</b>"
        : "🔔 <b>NHẮC NHẸ: CÒN 3 NGÀY HẾT HẠN SỬ DỤNG</b>";

    const sent = await sendTelegramRenewalPrompt({
      env,
      user,
      info,
      headline,
      fetchImpl: options.fetchImpl,
    });
    if (sent) {
      await markRenewalReminderSent(env.DB, user.telegram_user_id, todayVn);
      remindedCount++;
    }
  }

  return { ok: true, remindedCount };
}
