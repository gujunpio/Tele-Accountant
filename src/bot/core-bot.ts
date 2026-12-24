import {
  Bot,
  InlineKeyboard,
  InputFile,
  type Context,
  type Transformer,
} from "grammy";
import {
  downloadTelegramPhotoAsDataUrl,
  parseBillImageWithAi,
  parseMessageWithAi,
} from "../ai/parser";
import { getUserStaticQrPageUrl } from "../api/static-qr";
import {
  createDraft,
  deleteDraft,
  findActiveDraftByType,
  flipEntries,
  getDraft,
  getEntriesByIds,
  getOpenBalances,
  getOrCreatePerson,
  getPersonById,
  getRecentEntries,
  insertEntries,
  listAliases,
  listPeople,
  restoreEntries,
  softDeleteEntries,
  updateDraft,
  updateEntry,
} from "../db/ledger";
import {
  getOpenMonthsForPerson,
  issueSettlement,
  markSettlementPaid,
  voidSettlement,
} from "../db/settlements";
import {
  consumeDailyAiQuota,
  createPendingUser,
  ensureAdminBootstrapped,
  extendUserSubscription,
  getAdminUserId,
  getDaysRemaining,
  getUserById,
  isSubscriptionExpired,
  listAllUsers,
  setUserStatus,
  userToBankConfig,
  type UserProfile,
} from "../db/users";
import type { Env } from "../env";
import { formatPeriodLabel, renderInvoice } from "../invoice/vietqr";
import { generateLedgerCsv } from "../ledger/export";
import {
  evaluateDraftPipeline,
  looksLikeBankNotification,
  normalizeDraftItem,
} from "../ledger/split";
import {
  buildRenewalCaptionHtml,
  buildRenewalKeyboard,
  getMemberRenewalInfo,
  notifyAdminOfRenewalTransfer,
  notifyMemberSubscriptionExtended,
} from "../ledger/subscription";
import type {
  DraftPayload,
  EntryKind,
  PendingDraftItem,
} from "../ledger/types";
import {
  capitalizeSentence,
  flipKind,
  formatDateShort,
  formatEntryStatementHtml,
  formatVnd,
  parseAmountInput,
  todayInVietnam,
} from "../utils/format";
import { escapeHtml } from "../utils/security";
import {
  renderClarificationCard,
  renderEditPicker,
  renderEntryEditMenu,
  renderHistory,
  renderOpenBalances,
  renderSavedCard,
  renderSettlementMonthPicker,
  renderSettlementPersonPicker,
} from "./cards";

export type BotInfo = Bot["botInfo"];

let cachedBotToken: string | undefined;
let cachedBotInfo: BotInfo | undefined;

export interface CreateCoreBotOptions {
  botInfo?: BotInfo;
  fetchImpl?: typeof fetch;
  apiTransformer?: Transformer;
  now?: () => Date;
}

const PHOTO_DRAFT_TTL_SECONDS = 600;
const OCR_DRAFT_TTL_SECONDS = 900;
const CARD_DRAFT_TTL_SECONDS = 7 * 24 * 60 * 60;
const CLARIFY_DRAFT_TTL_SECONDS = 3600;

interface BotContext extends Context {
  userProfile?: UserProfile;
}

export async function createCoreBot(
  env: Env,
  options: CreateCoreBotOptions = {},
): Promise<Bot<BotContext>> {
  const nowFn = options.now ?? (() => new Date());

  let botInfo = options.botInfo;
  if (!botInfo && cachedBotToken === env.TELEGRAM_BOT_TOKEN && cachedBotInfo) {
    botInfo = cachedBotInfo;
  }

  const bot = new Bot<BotContext>(
    env.TELEGRAM_BOT_TOKEN,
    botInfo ? { botInfo } : undefined,
  );

  if (options.apiTransformer) {
    bot.api.config.use(options.apiTransformer);
  }

  if (!botInfo) {
    await bot.init();
    cachedBotToken = env.TELEGRAM_BOT_TOKEN;
    cachedBotInfo = bot.botInfo;
  }

  // ==================== MULTI-TENANT ACCESS & APPROVAL MIDDLEWARE ====================
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== "private") {
      return;
    }

    const from = ctx.from;
    if (!from?.id) {
      return;
    }

    const nowIso = nowFn().toISOString();
    const adminId = getAdminUserId(env);

    if (!adminId) {
      const text = ctx.message?.text?.trim() ?? "";
      if (text === "/myid" || text.startsWith("/myid ")) {
        await next();
        return;
      }
      await ctx.reply(
        "Bot chưa cấu hình <code>ALLOWED_TELEGRAM_USER_ID</code>.\nGõ /myid để lấy ID Telegram của bạn trước khi sử dụng.",
        { parse_mode: "HTML" },
      );
      return;
    }

    await ensureAdminBootstrapped(env.DB, env, nowIso);

    const existing = await getUserById(env.DB, from.id);
    if (existing) {
      if (existing.status === "active") {
        ctx.userProfile = existing;
        await next();
        return;
      }
      if (existing.status === "blocked") {
        // Silently ignore blocked users
        return;
      }
      // Pending user: remind gently only on /start
      const text = ctx.message?.text?.trim() ?? "";
      if (text === "/start" || text.startsWith("/start ")) {
        await ctx.reply(
          "⏳ Yêu cầu sử dụng Sổ Chi Hộ của bạn đang chờ quản trị viên duyệt. Khi được duyệt bot sẽ nhắn báo ngay!",
        );
      }
      return;
    }

    // Brand-new user: create pending request ONLY on /start (ignore random messages/callbacks)
    const text = ctx.message?.text?.trim() ?? "";
    if (text === "/start" || text.startsWith("/start ")) {
      const displayName = [from.first_name, from.last_name]
        .filter(Boolean)
        .join(" ")
        .trim();
      const username = from.username ?? "";
      const pending = await createPendingUser(
        env.DB,
        {
          telegramUserId: from.id,
          displayName: displayName || `User ${from.id}`,
          username,
        },
        nowIso,
      );

      await ctx.reply(
        [
          `👋 Xin chào <b>${escapeHtml(pending.display_name)}</b>!`,
          "Yêu cầu sử dụng <b>Sổ Chi Hộ &amp; Công Nợ</b> của bạn đã được gửi tới quản trị viên.",
          "Khi được duyệt, bot sẽ thông báo ngay để bạn bắt đầu dùng sổ riêng của mình.",
        ].join("\n"),
        { parse_mode: "HTML" },
      );

      const userHandle = username ? ` (@${escapeHtml(username)})` : "";
      const adminKb = new InlineKeyboard()
        .text("✅ Duyệt", `adm:ok:${pending.telegram_user_id}`)
        .text("❌ Từ chối", `adm:no:${pending.telegram_user_id}`);
      try {
        await bot.api.sendMessage(
          adminId,
          [
            "🆕 <b>Yêu cầu tham gia Sổ Chi Hộ</b>",
            `• Tên: <b>${escapeHtml(pending.display_name)}</b>${userHandle}`,
            `• ID: <code>${pending.telegram_user_id}</code>`,
          ].join("\n"),
          { parse_mode: "HTML", reply_markup: adminKb },
        );
      } catch (err) {
        console.error("Failed to notify admin of new user:", err);
      }
    }
  });

  function getOwner(ctx: BotContext): UserProfile {
    if (!ctx.userProfile) {
      throw new Error("Missing authenticated userProfile");
    }
    return ctx.userProfile;
  }

  // ==================== HELPER PIPELINE ====================

  async function replyWithRenewalQr(
    ctx: BotContext,
    user: UserProfile,
    todayVn: string,
    headline?: string,
  ): Promise<void> {
    const info = await getMemberRenewalInfo({
      db: env.DB,
      env,
      user,
      todayVn,
    });
    const caption = buildRenewalCaptionHtml({ user, info, headline });
    const kb = buildRenewalKeyboard();
    if (info.telegramQrPhotoUrl) {
      try {
        await ctx.replyWithPhoto(info.telegramQrPhotoUrl, {
          caption,
          parse_mode: "HTML",
          reply_markup: kb,
        });
        return;
      } catch (err) {
        console.error("Failed to send renewal QR photo, falling back to text:", err);
      }
    }
    await ctx.reply(caption, { parse_mode: "HTML", reply_markup: kb });
  }

  async function ensureSubscriptionActiveOrPrompt(
    ctx: BotContext,
    user: UserProfile,
    todayVn: string,
  ): Promise<boolean> {
    if (!isSubscriptionExpired(user, todayVn)) {
      return true;
    }
    await replyWithRenewalQr(
      ctx,
      user,
      todayVn,
      "⏳ <b>GÓI SỬ DỤNG CỦA BẠN ĐÃ HẾT HẠN</b>",
    );
    return false;
  }

  function renderOcrPendingView(params: {
    draftId: string;
    draft: Extract<DraftPayload, { type: "ocr_pending" }>;
    people: Awaited<ReturnType<typeof listPeople>>;
    hasRecentEntries: boolean;
  }): { text: string; reply_markup: InlineKeyboard } {
    const { draftId, draft, people, hasRecentEntries } = params;
    const kindLabelMap: Record<EntryKind, string> = {
      lend: "Bạn chi hộ",
      borrow: "Bạn nợ",
      payment_in: "Họ trả bạn",
      payment_out: "Bạn trả họ",
    };

    const lines = ["🧾 <b>Đã đọc thông tin từ ảnh bill:</b>"];
    lines.push(
      `• Số tiền: <b>${draft.amount ? formatVnd(draft.amount) : "Chưa rõ"}</b>`,
    );
    lines.push(`• Ngày: <code>${formatDateShort(draft.date)}</code>`);
    lines.push(
      draft.note
        ? `• Nội dung: <b>${escapeHtml(capitalizeSentence(draft.note))}</b>`
        : "• Nội dung: <i>(chưa có)</i>",
    );
    if (draft.kind) {
      lines.push(`• Loại: <b>${kindLabelMap[draft.kind]}</b>`);
    }
    if (draft.people.length > 0) {
      lines.push(
        `• Đối tượng: <b>${escapeHtml(draft.people.join(", "))}</b>`,
      );
    }

    const kb = new InlineKeyboard();

    if (!draft.kind) {
      lines.push("", "👉 Chọn loại giao dịch hoặc nhắn thẳng (VD: <code>chi hộ Minh</code>):");
      kb.text("➕ Mình chi hộ", `oc:k:${draftId}:lend`)
        .text("➖ Mình nợ", `oc:k:${draftId}:borrow`)
        .row()
        .text("💰 Họ trả mình", `oc:k:${draftId}:payment_in`)
        .text("💸 Mình trả họ", `oc:k:${draftId}:payment_out`)
        .row();
    } else if (draft.people.length === 0) {
      lines.push(
        "",
        "👤 <b>Khoản này liên quan tới ai?</b> Chọn nhanh bên dưới hoặc nhắn tên người mới (VD: <code>Minh</code> hoặc <code>Nam, Lan chia đều</code>):",
      );
      const topPeople = people.slice(0, 6);
      for (let i = 0; i < topPeople.length; i += 2) {
        const p1 = topPeople[i]!;
        kb.text(`👤 ${p1.name.slice(0, 16)}`, `oc:p:${draftId}:${p1.id}`);
        const p2 = topPeople[i + 1];
        if (p2) {
          kb.text(`👤 ${p2.name.slice(0, 16)}`, `oc:p:${draftId}:${p2.id}`);
        }
        kb.row();
      }
    } else if (!draft.note) {
      lines.push(
        "",
        "📝 <b>Bạn muốn ghi nội dung gì cho khoản này?</b> Nhắn nội dung hoặc bấm <b>Lưu luôn</b> bên dưới:",
      );
      kb.text("✅ Lưu luôn (không cần ghi chú)", `oc:sv:${draftId}`).row();
    } else {
      lines.push("", "Bấm <b>Lưu khoản này</b> hoặc chỉnh lại nếu cần:");
      kb.text("✅ Lưu khoản này", `oc:sv:${draftId}`).row();
    }

    kb.text("✏️ Sửa nội dung", `oc:en:${draftId}`)
      .text("💰 Sửa tiền", `oc:ea:${draftId}`)
      .row();

    if (hasRecentEntries && !draft.kind && draft.people.length === 0) {
      kb.text("📎 Gắn ảnh vào khoản đã ghi", `oc:at:${draftId}`).row();
    }
    kb.text("❌ Bỏ qua", `oc:x:${draftId}`);

    return { text: lines.join("\n"), reply_markup: kb };
  }

  async function commitOcrPendingDraft(params: {
    ctx: BotContext;
    ownerId: number;
    draftId: string;
    draft: Extract<DraftPayload, { type: "ocr_pending" }>;
    editInPlace: boolean;
  }): Promise<void> {
    if (
      !params.draft.amount ||
      params.draft.amount <= 0 ||
      !params.draft.kind ||
      params.draft.people.length === 0
    ) {
      return;
    }
    await deleteDraft(env.DB, params.ownerId, params.draftId);
    const item = normalizeDraftItem({
      kind: params.draft.kind,
      people: params.draft.people,
      amount: Math.round(params.draft.amount),
      amount_is_total: true,
      split: "none",
      include_me: null,
      split_divisor: null,
      note: params.draft.note,
      date: params.draft.date,
    });
    await advanceClarifyOrCommit({
      ctx: params.ctx,
      ownerId: params.ownerId,
      draftId: null,
      payload: {
        type: "clarify",
        raw_text: `[Bill OCR] ${params.draft.summary || params.draft.note}`,
        photo_file_id: params.draft.photo_file_id,
        source_update_id: params.draft.source_update_id,
        is_bank_notification: false,
        confirmed_bank: true,
        items: [item],
      },
      editInPlace: params.editInPlace,
    });
  }

  async function processTextMessage(
    ctx: BotContext,
    rawText: string,
    photoFileId: string | null,
    isForwarded: boolean,
    editExistingMessage = false,
  ): Promise<void> {
    const user = getOwner(ctx);
    const ownerId = user.telegram_user_id;
    const now = nowFn();
    const today = todayInVietnam(now);

    if (!(await ensureSubscriptionActiveOrPrompt(ctx, user, today))) {
      return;
    }

    try {
      await ctx.replyWithChatAction("typing");
    } catch {
      // Non-fatal
    }

    // Per-user daily AI quota check (limit <= 0 means unlimited, still tracks usage)
    const quota = await consumeDailyAiQuota(
      env.DB,
      ownerId,
      today,
      user.daily_ai_limit,
    );
    if (!quota.allowed) {
      const miniAppUrl = env.WORKER_URL?.trim();
      const kb =
        miniAppUrl && miniAppUrl.startsWith("https://")
          ? new InlineKeyboard().webApp("📱 Mở Form nhập tay", miniAppUrl)
          : undefined;
      await ctx.reply(
        `⚠️ Bạn đã dùng hết hạn mức phân tích AI hôm nay (<b>${quota.used}/${quota.limit}</b> lượt).\nBạn vẫn có thể nhập giao dịch miễn phí bằng <b>Form Mini App</b> bên dưới, hạn mức AI sẽ tự reset vào ngày mai.`,
        { parse_mode: "HTML", reply_markup: kb },
      );
      return;
    }

    let attachedPhotoId = photoFileId;
    if (!attachedPhotoId) {
      const pendingPhoto = await findActiveDraftByType(
        env.DB,
        ownerId,
        "photo",
        now,
      );
      if (pendingPhoto) {
        attachedPhotoId = pendingPhoto.payload.photo_file_id;
        await deleteDraft(env.DB, ownerId, pendingPhoto.id);
      }
    }

    const [people, aliases] = await Promise.all([
      listPeople(env.DB, ownerId),
      listAliases(env.DB, ownerId),
    ]);

    const aiResult = await parseMessageWithAi({
      messageText: rawText,
      today,
      people,
      aliases,
      env,
      userRole: user.role,
      fetchImpl: options.fetchImpl,
    });

    if (!aiResult.ok || !aiResult.data) {
      const retryId = await createDraft(
        env.DB,
        ownerId,
        {
          type: "retry",
          raw_text: rawText,
          photo_file_id: attachedPhotoId,
          source_update_id: ctx.update.update_id,
        },
        CLARIFY_DRAFT_TTL_SECONDS,
        now,
      );
      const kb = new InlineKeyboard().text("🔄 Thử lại", `rt:${retryId}`);
      const miniAppUrl = env.WORKER_URL?.trim();
      if (miniAppUrl && miniAppUrl.startsWith("https://")) {
        kb.webApp("📱 Mở Form nhập tay", miniAppUrl);
      }
      const errorText = [
        "⚠️ <b>Không thể phân tích tin nhắn lúc này.</b>",
        "Bot không tự đoán để tránh ghi sai dữ liệu. Bạn có thể bấm <b>Thử lại</b> hoặc nhập nhanh qua <b>Form Mini App</b>.",
      ].join("\n");

      if (editExistingMessage && ctx.callbackQuery) {
        await ctx.editMessageText(errorText, {
          parse_mode: "HTML",
          reply_markup: kb,
        });
      } else {
        await ctx.reply(errorText, { parse_mode: "HTML", reply_markup: kb });
      }
      return;
    }

    const validItems: PendingDraftItem[] = aiResult.data.items
      .filter(
        (item) =>
          item.amount !== null && item.amount > 0 && item.people.length > 0,
      )
      .map((item) =>
        normalizeDraftItem({
          kind: item.kind ?? null,
          people: item.people,
          amount: Math.round(item.amount!),
          amount_is_total: item.amount_is_total,
          split: item.split,
          include_me: item.include_me,
          split_divisor: item.split_divisor ?? null,
          note: item.note ?? "",
          date: item.date ?? today,
        }),
      );

    if (validItems.length === 0) {
      const msg = [
        "ℹ️ Không tìm thấy khoản tiền hoặc tên người cụ thể nên chưa lưu gì.",
        "",
        "Ví dụ cách nhắn:",
        "• <code>chi hộ Minh 150k tiền cơm</code>",
        "• <code>nợ Hùng 200k vé xe</code>",
        "• <code>chia đôi 90k với Nam</code>",
      ].join("\n");
      if (editExistingMessage && ctx.callbackQuery) {
        await ctx.editMessageText(msg, { parse_mode: "HTML" });
      } else {
        await ctx.reply(msg, { parse_mode: "HTML" });
      }
      return;
    }

    const isBankNotification =
      Boolean(aiResult.data.is_bank_notification) ||
      isForwarded ||
      looksLikeBankNotification(rawText);

    await advanceClarifyOrCommit({
      ctx,
      ownerId,
      draftId: null,
      payload: {
        type: "clarify",
        raw_text: rawText,
        photo_file_id: attachedPhotoId,
        source_update_id: ctx.update.update_id,
        is_bank_notification: isBankNotification,
        confirmed_bank: false,
        items: validItems,
      },
      people,
      aliases,
      editInPlace: editExistingMessage,
    });
  }

  async function advanceClarifyOrCommit(params: {
    ctx: BotContext;
    ownerId: number;
    draftId: string | null;
    payload: Extract<DraftPayload, { type: "clarify" }>;
    people?: Awaited<ReturnType<typeof listPeople>>;
    aliases?: Awaited<ReturnType<typeof listAliases>>;
    editInPlace: boolean;
  }): Promise<void> {
    const now = nowFn();
    const people = params.people ?? (await listPeople(env.DB, params.ownerId));
    const aliases =
      params.aliases ?? (await listAliases(env.DB, params.ownerId));

    const evaluation = evaluateDraftPipeline({
      items: params.payload.items,
      people,
      aliases,
      photoFileId: params.payload.photo_file_id,
      sourceUpdateId: params.payload.source_update_id,
      isBankNotification: params.payload.is_bank_notification,
      confirmedBank: params.payload.confirmed_bank,
    });

    if (evaluation.status === "clarify") {
      let draftId = params.draftId;
      if (draftId) {
        await updateDraft(
          env.DB,
          params.ownerId,
          draftId,
          params.payload,
          CLARIFY_DRAFT_TTL_SECONDS,
          now,
        );
      } else {
        draftId = await createDraft(
          env.DB,
          params.ownerId,
          params.payload,
          CLARIFY_DRAFT_TTL_SECONDS,
          now,
        );
      }

      const rendered = renderClarificationCard(evaluation.question, draftId);
      if (params.editInPlace && params.ctx.callbackQuery) {
        await params.ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
      } else {
        await params.ctx.reply(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
      }
      return;
    }

    if (params.draftId) {
      await deleteDraft(env.DB, params.ownerId, params.draftId);
    }

    const { entries, newPersonIds } = await insertEntries(
      env.DB,
      params.ownerId,
      evaluation.entries,
      now.toISOString(),
    );

    const cardDraftId = await createDraft(
      env.DB,
      params.ownerId,
      {
        type: "card",
        entry_ids: entries.map((e) => e.id),
        new_person_ids: newPersonIds,
      },
      CARD_DRAFT_TTL_SECONDS,
      now,
    );

    const rendered = renderSavedCard({
      entries,
      cardDraftId,
      newPersonIds,
    });

    if (params.editInPlace && params.ctx.callbackQuery) {
      await params.ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
    } else {
      await params.ctx.reply(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
    }
  }

  // ==================== COMMANDS (NEVER CALL AI) ====================

  bot.command("myid", async (ctx) => {
    await ctx.reply(
      `ID Telegram của bạn là: <code>${escapeHtml(String(ctx.from?.id ?? ""))}</code>`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("start", async (ctx) => {
    const user = getOwner(ctx);
    const today = todayInVietnam(nowFn());
    const miniAppUrl = env.WORKER_URL?.trim();
    const kb =
      miniAppUrl && miniAppUrl.startsWith("https://")
        ? new InlineKeyboard().webApp("📱 Mở Sổ Mini App", miniAppUrl)
        : undefined;

    const lines = [
      "<b>📒 Sổ Chi Hộ &amp; Công Nợ</b>",
      "",
      "Nhắn tự nhiên để ghi sổ riêng của bạn, ví dụ:",
      "• <code>chi hộ Minh 150k tiền cơm</code>",
      "• <code>nợ Hùng 200k vé xe</code>",
      "• <code>Nam trả mình 100k</code>",
      "• <code>trả hộ Nam, Lan ăn trưa 150k chia 3</code>",
      "• Hoặc gửi <b>ảnh hoá đơn / bill</b> — bot tự đọc số tiền, ngày tháng &amp; hỏi bổ sung!",
      "",
      "<b>Lệnh nhanh:</b>",
      "• /no — Xem công nợ đang mở theo từng người",
      "• /chot — Chốt sổ &amp; tạo phiếu VietQR",
      "• /lichsu — 10 giao dịch gần nhất (sửa / hoàn tác)",
      "• /xuat — Xuất toàn bộ sổ ra file CSV",
    ];

    if (user.role === "admin") {
      lines.push("• /thanhvien — Quản lý, duyệt &amp; gia hạn thành viên");
    } else {
      lines.push("• /giahan — Xem hạn sử dụng &amp; mã QR duy trì");
      const daysLeft = getDaysRemaining(user, today);
      if (daysLeft !== null && user.expires_at) {
        const exp = formatDateShort(user.expires_at);
        if (daysLeft < 0) {
          lines.push(
            "",
            `⏳ <i>Gói sử dụng đã hết hạn (${exp}). Gõ /giahan để lấy mã QR duy trì.</i>`,
          );
        } else {
          const planLabel =
            user.plan === "trial" ? "Dùng thử miễn phí" : "Đang hoạt động";
          lines.push(
            "",
            `📅 <i>${planLabel}: còn <b>${daysLeft} ngày</b> (đến ${exp}).</i>`,
          );
        }
      }
    }

    if (!user.bank_account_no) {
      lines.push(
        "",
        "💡 <i>Mở Mini App -> tab <b>Cài đặt</b> để điền thông tin ngân hàng &amp; ảnh QR của riêng bạn.</i>",
      );
    }

    await ctx.reply(lines.join("\n"), {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  });

  bot.command(["giahan", "goi"], async (ctx) => {
    const user = getOwner(ctx);
    const today = todayInVietnam(nowFn());
    if (user.role === "admin" || user.plan === "lifetime") {
      await ctx.reply(
        "👑 Bạn là quản trị viên — tài khoản của bạn không giới hạn thời gian sử dụng.",
      );
      return;
    }
    await replyWithRenewalQr(ctx, user, today);
  });

  bot.command("no", async (ctx) => {
    const ownerId = getOwner(ctx).telegram_user_id;
    const balances = await getOpenBalances(env.DB, ownerId);
    await ctx.reply(renderOpenBalances(balances), { parse_mode: "HTML" });
  });

  bot.command("lichsu", async (ctx) => {
    const ownerId = getOwner(ctx).telegram_user_id;
    const recent = await getRecentEntries(env.DB, ownerId, 10);
    const rendered = renderHistory(recent);
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  });

  bot.command("chot", async (ctx) => {
    const ownerId = getOwner(ctx).telegram_user_id;
    const balances = await getOpenBalances(env.DB, ownerId);
    const rendered = renderSettlementPersonPicker(balances);
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  });

  bot.command("xuat", async (ctx) => {
    const ownerId = getOwner(ctx).telegram_user_id;
    try {
      await ctx.replyWithChatAction("upload_document");
    } catch {
      // Non-fatal
    }
    const exported = await generateLedgerCsv(env.DB, ownerId, nowFn());
    const bytes = new TextEncoder().encode(exported.csv);
    const caption = [
      "📤 <b>Xuất dữ liệu Sổ Chi Hộ</b>",
      `• Tổng số giao dịch: <b>${exported.rowCount}</b> (${exported.openCount} đang mở, ${exported.closedCount} đã chốt)`,
      "<i>File chuẩn UTF-8 BOM, mở trực tiếp bằng Excel hoặc Google Sheets.</i>",
    ].join("\n");

    await ctx.replyWithDocument(new InputFile(bytes, exported.filename), {
      caption,
      parse_mode: "HTML",
    });
  });

  bot.command("thanhvien", async (ctx) => {
    const user = getOwner(ctx);
    if (user.role !== "admin") {
      await ctx.reply("Lệnh này chỉ dành cho quản trị viên.");
      return;
    }

    const today = todayInVietnam(nowFn());
    const users = await listAllUsers(env.DB);
    const lines = ["👥 <b>Danh sách thành viên Sổ Chi Hộ</b>", ""];
    const kb = new InlineKeyboard();

    for (const u of users) {
      const daysLeft = getDaysRemaining(u, today);
      let badge: string;
      if (u.role === "admin") {
        badge = "👑 Admin (Vĩnh viễn)";
      } else if (u.status === "pending") {
        badge = "⏳ Chờ duyệt";
      } else if (u.status === "blocked") {
        badge = "🔒 Đã khoá";
      } else if (daysLeft !== null && daysLeft < 0) {
        badge = `⚠️ Hết hạn (${formatDateShort(u.expires_at!)})`;
      } else if (daysLeft !== null && u.expires_at) {
        badge = `✅ Còn ${daysLeft} ngày (${formatDateShort(u.expires_at)})`;
      } else {
        badge = "✅ Đang hoạt động";
      }
      const handle = u.username ? ` (@${escapeHtml(u.username)})` : "";
      lines.push(
        `• <b>${escapeHtml(u.display_name)}</b>${handle} — ${badge} (<code>${u.telegram_user_id}</code>)`,
      );

      if (u.role !== "admin") {
        if (u.status === "pending") {
          kb.text(`✅ Duyệt ${u.display_name.slice(0, 12)}`, `adm:ok:${u.telegram_user_id}`)
            .text("❌ Từ chối", `adm:no:${u.telegram_user_id}`)
            .row();
        } else if (u.status === "active") {
          kb.text(`📅 +30d ${u.display_name.slice(0, 10)}`, `adm:ext:${u.telegram_user_id}:30`)
            .text("🔒 Khoá", `adm:no:${u.telegram_user_id}`)
            .row();
        } else {
          kb.text(`🔓 Mở lại ${u.display_name.slice(0, 14)}`, `adm:ok:${u.telegram_user_id}`).row();
        }
      }
    }

    await ctx.reply(lines.join("\n"), {
      parse_mode: "HTML",
      reply_markup: kb,
    });
  });

  // ==================== PHOTO & TEXT MESSAGES ====================

  bot.on("message:photo", async (ctx) => {
    const user = getOwner(ctx);
    const ownerId = user.telegram_user_id;
    const photos = ctx.message.photo;
    const bestPhoto = photos[photos.length - 1];
    const fileId = bestPhoto?.file_id;
    if (!fileId) return;

    const now = nowFn();
    const today = todayInVietnam(now);
    const caption = ctx.message.caption?.trim() ?? "";

    // 1. Explicit "add bill photo to existing entry" mode — attach directly, no OCR needed
    const activeAttach = await findActiveDraftByType(
      env.DB,
      ownerId,
      "attach_photo",
      now,
    );
    if (activeAttach && !caption) {
      await deleteDraft(env.DB, ownerId, activeAttach.id);
      const updated = await updateEntry(
        env.DB,
        ownerId,
        activeAttach.payload.entry_id,
        { photo_file_id: fileId },
      );
      if (!updated) {
        await ctx.reply(
          "⚠️ Không tìm thấy giao dịch để gắn ảnh (có thể đã bị xoá).",
        );
        return;
      }

      const cardDraftId =
        activeAttach.payload.card_draft_id ??
        (await createDraft(
          env.DB,
          ownerId,
          { type: "card", entry_ids: [updated.id], new_person_ids: [] },
          CARD_DRAFT_TTL_SECONDS,
          now,
        ));
      const cardDraft = await getDraft(env.DB, ownerId, cardDraftId, now);
      const entryIds =
        cardDraft && cardDraft.type === "card"
          ? cardDraft.entry_ids
          : [updated.id];
      const newPersonIds =
        cardDraft && cardDraft.type === "card" ? cardDraft.new_person_ids : [];
      const entries = await getEntriesByIds(env.DB, ownerId, entryIds);
      const rendered = renderSavedCard({ entries, cardDraftId, newPersonIds });
      await ctx.reply(`📎 Đã gắn ảnh bill thành công!\n\n${rendered.text}`, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      return;
    }

    // 2. Subscription expiry check before creating new entries / running Vision OCR
    if (!(await ensureSubscriptionActiveOrPrompt(ctx, user, today))) {
      return;
    }

    const isForwarded = Boolean(
      (ctx.message as { forward_origin?: unknown; forward_date?: unknown })
        .forward_origin ||
        (ctx.message as { forward_date?: unknown }).forward_date,
    );

    // 3. Try AI Vision OCR on the photo (prefer medium-high resolution <= 1.5MB for fast OCR)
    try {
      await ctx.replyWithChatAction("typing");
    } catch {
      // Non-fatal
    }

    const ocrCandidate =
      [...photos]
        .reverse()
        .find((p) => !p.file_size || p.file_size <= 1_500_000) ?? bestPhoto;
    const download = await downloadTelegramPhotoAsDataUrl({
      botToken: env.TELEGRAM_BOT_TOKEN,
      fileId: ocrCandidate.file_id,
      fetchImpl: options.fetchImpl,
    });

    if (download.ok) {
      const quota = await consumeDailyAiQuota(
        env.DB,
        ownerId,
        today,
        user.daily_ai_limit,
      );
      if (quota.allowed) {
        const [people, aliases] = await Promise.all([
          listPeople(env.DB, ownerId),
          listAliases(env.DB, ownerId),
        ]);
        const ocrRes = await parseBillImageWithAi({
          imageDataUrl: download.dataUrl,
          caption,
          today,
          people,
          aliases,
          env,
          userRole: user.role,
          fetchImpl: options.fetchImpl,
        });

        if (!ocrRes.ok) {
          console.error("Bill Vision OCR failed:", ocrRes.model, ocrRes.error);
        }

        if (
          ocrRes.ok &&
          ocrRes.data &&
          ocrRes.data.amount &&
          ocrRes.data.amount > 0
        ) {
          const ocr = ocrRes.data;
          const entryDate = ocr.date ?? today;

          // If OCR + caption already extracted BOTH amount and people -> go straight into clarify/commit pipeline!
          if (ocr.people.length > 0) {
            const item = normalizeDraftItem({
              kind: ocr.kind ?? null,
              people: ocr.people,
              amount: Math.round(ocr.amount!),
              amount_is_total: ocr.amount_is_total,
              split: ocr.split,
              include_me: ocr.include_me,
              split_divisor: ocr.split_divisor ?? null,
              note: ocr.note ?? "",
              date: entryDate,
            });
            await advanceClarifyOrCommit({
              ctx,
              ownerId,
              draftId: null,
              payload: {
                type: "clarify",
                raw_text: caption || `[Bill OCR] ${ocr.summary || ocr.note}`,
                photo_file_id: fileId,
                source_update_id: ctx.update.update_id,
                is_bank_notification:
                  Boolean(ocr.is_bank_notification) || isForwarded,
                confirmed_bank: !Boolean(ocr.is_bank_notification) && !isForwarded,
                items: [item],
              },
              people,
              aliases,
              editInPlace: false,
            });
            return;
          }

          // OCR found amount/date/note, missing person (and maybe direction) -> interactive follow-up!
          const existingOcr = await findActiveDraftByType(
            env.DB,
            ownerId,
            "ocr_pending",
            now,
          );
          if (existingOcr) {
            await deleteDraft(env.DB, ownerId, existingOcr.id);
          }

          const ocrPayload: Extract<DraftPayload, { type: "ocr_pending" }> = {
            type: "ocr_pending",
            photo_file_id: fileId,
            source_update_id: ctx.update.update_id,
            amount: Math.round(ocr.amount!),
            date: entryDate,
            note: ocr.note ?? "",
            kind: ocr.kind ?? null,
            people: [],
            is_bank_notification: Boolean(ocr.is_bank_notification),
            summary: ocr.summary ?? "",
            awaiting_field: ocr.kind ? "person" : null,
          };
          const ocrDraftId = await createDraft(
            env.DB,
            ownerId,
            ocrPayload,
            OCR_DRAFT_TTL_SECONDS,
            now,
          );
          const recent = !caption ? await getRecentEntries(env.DB, ownerId, 4) : [];
          const rendered = renderOcrPendingView({
            draftId: ocrDraftId,
            draft: ocrPayload,
            people,
            hasRecentEntries: recent.length > 0,
          });
          await ctx.reply(rendered.text, {
            parse_mode: "HTML",
            reply_markup: rendered.reply_markup,
          });
          return;
        }
      }
    }

    // 4. Fallback if photo wasn't a readable receipt or OCR failed
    if (!caption) {
      const photoDraftId = await createDraft(
        env.DB,
        ownerId,
        {
          type: "photo",
          photo_file_id: fileId,
          source_update_id: ctx.update.update_id,
        },
        PHOTO_DRAFT_TTL_SECONDS,
        now,
      );

      const recent = await getRecentEntries(env.DB, ownerId, 6);
      const quickTargets = [
        ...recent.filter((e) => !e.photo_file_id),
        ...recent.filter((e) => Boolean(e.photo_file_id)),
      ].slice(0, 4);

      const kb = new InlineKeyboard();
      for (const e of quickTargets) {
        const noteShort = e.note ? ` (${e.note.slice(0, 14)})` : "";
        const label = `📎 ${e.person_name.slice(0, 12)} • ${formatVnd(e.amount)}${noteShort}`;
        kb.text(label, `ap:${photoDraftId}:${e.id}`).row();
      }

      const lines = [
        "📷 <b>Đã nhận ảnh hoá đơn</b> (giữ trong 10 phút).",
        "• Nhắn nội dung giao dịch để tạo khoản mới (VD: <code>chi hộ Minh 150k tiền cơm</code>)",
      ];
      if (quickTargets.length > 0) {
        lines.push(
          "• Hoặc bấm chọn 1 khoản đã ghi bên dưới để <b>gắn ảnh bill vào sau</b>:",
        );
      }

      await ctx.reply(lines.join("\n"), {
        parse_mode: "HTML",
        reply_markup: quickTargets.length > 0 ? kb : undefined,
      });
      return;
    }

    await processTextMessage(ctx, caption, fileId, isForwarded);
  });

  bot.on("message:text", async (ctx) => {
    const user = getOwner(ctx);
    const ownerId = user.telegram_user_id;
    const text = ctx.message.text.trim();
    if (!text) return;

    if (text.startsWith("/")) {
      await ctx.reply(
        "Lệnh chưa được hỗ trợ. Dùng /start, /no, /lichsu, /chot, /xuat, /giahan hoặc nhắn tự nhiên để ghi giao dịch.",
      );
      return;
    }

    const now = nowFn();

    const activeAttach = await findActiveDraftByType(
      env.DB,
      ownerId,
      "attach_photo",
      now,
    );
    if (
      activeAttach &&
      (text.toLowerCase() === "huỷ" || text.toLowerCase() === "huy")
    ) {
      await deleteDraft(env.DB, ownerId, activeAttach.id);
      await ctx.reply("Đã huỷ thêm ảnh bill.");
      return;
    }

    const activeEdit = await findActiveDraftByType(
      env.DB,
      ownerId,
      "edit_input",
      now,
    );
    if (activeEdit) {
      await handleEditInputReply(
        ctx,
        ownerId,
        activeEdit.id,
        activeEdit.payload,
        text,
      );
      return;
    }

    // Handle active Bill OCR interactive follow-up!
    const activeOcr = await findActiveDraftByType(
      env.DB,
      ownerId,
      "ocr_pending",
      now,
    );
    if (activeOcr) {
      const lower = text.toLowerCase();
      if (lower === "huỷ" || lower === "huy") {
        await deleteDraft(env.DB, ownerId, activeOcr.id);
        await ctx.reply("Đã huỷ xử lý ảnh bill này.");
        return;
      }

      const ocrDraft = activeOcr.payload;
      if (ocrDraft.awaiting_field === "note") {
        const nextNote = text === "-" ? "" : text;
        const updatedDraft = {
          ...ocrDraft,
          note: nextNote,
          awaiting_field: null as null,
        };
        if (updatedDraft.kind && updatedDraft.people.length > 0 && updatedDraft.amount) {
          await commitOcrPendingDraft({
            ctx,
            ownerId,
            draftId: activeOcr.id,
            draft: updatedDraft,
            editInPlace: false,
          });
          return;
        }
        await updateDraft(env.DB, ownerId, activeOcr.id, updatedDraft);
        const people = await listPeople(env.DB, ownerId);
        const rendered = renderOcrPendingView({
          draftId: activeOcr.id,
          draft: updatedDraft,
          people,
          hasRecentEntries: false,
        });
        await ctx.reply(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        return;
      }

      if (ocrDraft.awaiting_field === "amount") {
        const parsedAmt = parseAmountInput(text);
        if (!parsedAmt) {
          await ctx.reply(
            "⚠️ Số tiền không hợp lệ. Nhập lại ví dụ <code>185k</code>, <code>250000</code> (hoặc nhắn <code>huỷ</code>).",
            { parse_mode: "HTML" },
          );
          return;
        }
        const updatedDraft = {
          ...ocrDraft,
          amount: parsedAmt,
          awaiting_field: null as null,
        };
        await updateDraft(env.DB, ownerId, activeOcr.id, updatedDraft);
        const people = await listPeople(env.DB, ownerId);
        const rendered = renderOcrPendingView({
          draftId: activeOcr.id,
          draft: updatedDraft,
          people,
          hasRecentEntries: false,
        });
        await ctx.reply(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        return;
      }

      // If awaiting person AND user typed a simple person name (no digits, no split words)
      const looksSimpleName =
        ocrDraft.awaiting_field === "person" &&
        Boolean(ocrDraft.kind) &&
        Boolean(ocrDraft.amount) &&
        !/\d/.test(text) &&
        !/\b(chia|đều|đôi|share|chi hộ|trả hộ|nợ|trả|vay)\b/i.test(text) &&
        text.length <= 45;

      if (looksSimpleName) {
        const names = text
          .split(/[,&]|(?:\svà\s)/i)
          .map((s) => s.trim())
          .filter(Boolean);
        if (names.length === 1) {
          const updatedDraft = {
            ...ocrDraft,
            people: names,
            awaiting_field: ocrDraft.note ? (null as null) : ("note" as const),
          };
          if (updatedDraft.note) {
            await commitOcrPendingDraft({
              ctx,
              ownerId,
              draftId: activeOcr.id,
              draft: updatedDraft,
              editInPlace: false,
            });
            return;
          }
          await updateDraft(env.DB, ownerId, activeOcr.id, updatedDraft);
          const people = await listPeople(env.DB, ownerId);
          const rendered = renderOcrPendingView({
            draftId: activeOcr.id,
            draft: updatedDraft,
            people,
            hasRecentEntries: false,
          });
          await ctx.reply(rendered.text, {
            parse_mode: "HTML",
            reply_markup: rendered.reply_markup,
          });
          return;
        }
      }

      // Otherwise combine OCR bill facts (amount + date + note + photo) with the user's natural text!
      await deleteDraft(env.DB, ownerId, activeOcr.id);
      const kindPrefix =
        ocrDraft.kind === "lend"
          ? "chi hộ"
          : ocrDraft.kind === "borrow"
            ? "mình nợ"
            : ocrDraft.kind === "payment_in"
              ? "trả mình"
              : ocrDraft.kind === "payment_out"
                ? "mình trả"
                : "";
      const billHint = [
        ocrDraft.amount ? `${ocrDraft.amount}đ` : "",
        `ngày ${ocrDraft.date}`,
        ocrDraft.note ? `nội dung: ${ocrDraft.note}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const combined = `${kindPrefix ? `${kindPrefix} ` : ""}${text} (theo bill: ${billHint})`;
      await processTextMessage(ctx, combined, ocrDraft.photo_file_id, false);
      return;
    }

    const isForwarded = Boolean(
      (ctx.message as { forward_origin?: unknown; forward_date?: unknown })
        .forward_origin ||
        (ctx.message as { forward_date?: unknown }).forward_date,
    );

    await processTextMessage(ctx, text, null, isForwarded);
  });

  async function handleEditInputReply(
    ctx: BotContext,
    ownerId: number,
    editDraftId: string,
    editDraft: Extract<DraftPayload, { type: "edit_input" }>,
    inputText: string,
  ): Promise<void> {
    if (
      inputText.toLowerCase() === "huỷ" ||
      inputText.toLowerCase() === "huy"
    ) {
      await deleteDraft(env.DB, ownerId, editDraftId);
      await ctx.reply("Đã huỷ chỉnh sửa.");
      return;
    }

    let updated = null;
    if (editDraft.field === "amount") {
      const amount = parseAmountInput(inputText);
      if (!amount) {
        await ctx.reply(
          "⚠️ Số tiền không hợp lệ. Nhập lại ví dụ <code>75k</code>, <code>150000</code>, <code>1tr2</code> (hoặc nhắn <code>huỷ</code>).",
          { parse_mode: "HTML" },
        );
        return;
      }
      updated = await updateEntry(env.DB, ownerId, editDraft.entry_id, {
        amount,
      });
    } else if (editDraft.field === "note") {
      const note = inputText === "-" ? "" : inputText;
      updated = await updateEntry(env.DB, ownerId, editDraft.entry_id, { note });
    } else if (editDraft.field === "person") {
      const { person } = await getOrCreatePerson(env.DB, ownerId, inputText);
      updated = await updateEntry(env.DB, ownerId, editDraft.entry_id, {
        person_id: person.id,
      });
    }

    await deleteDraft(env.DB, ownerId, editDraftId);

    if (!updated) {
      await ctx.reply(
        "⚠️ Không tìm thấy giao dịch để cập nhật (có thể đã bị xoá).",
      );
      return;
    }

    const cardDraftId =
      editDraft.card_draft_id ??
      (await createDraft(
        env.DB,
        ownerId,
        { type: "card", entry_ids: [updated.id], new_person_ids: [] },
        CARD_DRAFT_TTL_SECONDS,
        nowFn(),
      ));

    const cardDraft = await getDraft(env.DB, ownerId, cardDraftId, nowFn());
    const entryIds =
      cardDraft && cardDraft.type === "card"
        ? cardDraft.entry_ids
        : [updated.id];
    const newPersonIds =
      cardDraft && cardDraft.type === "card" ? cardDraft.new_person_ids : [];
    const entries = await getEntriesByIds(env.DB, ownerId, entryIds);

    const rendered = renderSavedCard({
      entries,
      cardDraftId,
      newPersonIds,
    });
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  }

  // ==================== CALLBACK QUERIES ====================

  bot.on("callback_query:data", async (ctx) => {
    const user = getOwner(ctx);
    const ownerId = user.telegram_user_id;
    const data = ctx.callbackQuery.data;
    const parts = data.split(":");
    const action = parts[0];
    const now = nowFn();

    // 0. Admin user approval / block / subscription extend:
    //    adm:ok:<userId> | adm:no:<userId> | adm:ext:<userId>:<days> | adm:rej:<userId>
    if (action === "adm" && parts[1] && parts[2]) {
      if (user.role !== "admin") {
        await ctx.answerCallbackQuery({ text: "Không có quyền." });
        return;
      }
      const subAction = parts[1];
      const targetUserId = Number(parts[2]);
      const today = todayInVietnam(now);

      if (subAction === "ext") {
        const days = Math.max(1, Math.min(365, Number(parts[3] ?? 30) || 30));
        const updated = await extendUserSubscription(
          env.DB,
          targetUserId,
          days,
          now.toISOString(),
          today,
        );
        if (!updated) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy người dùng." });
          return;
        }
        const expText = updated.expires_at
          ? formatDateShort(updated.expires_at)
          : "—";
        await ctx.editMessageText(
          `✅ Đã cộng <b>+${days} ngày</b> cho <b>${escapeHtml(updated.display_name)}</b> (<code>${updated.telegram_user_id}</code>).\n📅 Hạn mới: <b>${expText}</b>`,
          { parse_mode: "HTML" },
        );
        await ctx.answerCallbackQuery({ text: `Đã cộng +${days} ngày!` });
        try {
          await notifyMemberSubscriptionExtended({
            env,
            member: updated,
            daysAdded: days,
            fetchImpl: options.fetchImpl,
          });
        } catch (err) {
          console.error("Failed to notify member of extension:", err);
        }
        return;
      }

      if (subAction === "rej") {
        const target = await getUserById(env.DB, targetUserId);
        await ctx.editMessageText(
          `❌ Đã đánh dấu <b>chưa nhận được</b> chuyển khoản từ <b>${escapeHtml(target?.display_name ?? String(targetUserId))}</b>.`,
          { parse_mode: "HTML" },
        );
        await ctx.answerCallbackQuery({ text: "Đã báo lại thành viên." });
        if (target) {
          try {
            await bot.api.sendMessage(
              target.telegram_user_id,
              "⚠️ Quản trị viên chưa thấy khoản chuyển khoản của bạn. Vui lòng kiểm tra lại số tài khoản / nội dung chuyển khoản hoặc nhắn trực tiếp quản trị viên nhé.",
            );
          } catch {
            // Non-fatal
          }
        }
        return;
      }

      const nextStatus = subAction === "ok" ? "active" : "blocked";
      const updated = await setUserStatus(
        env.DB,
        targetUserId,
        nextStatus,
        now.toISOString(),
        today,
      );
      if (!updated) {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy người dùng." });
        return;
      }

      if (nextStatus === "active") {
        const expText = updated.expires_at
          ? ` (dùng thử miễn phí đến ${formatDateShort(updated.expires_at)})`
          : "";
        await ctx.editMessageText(
          `✅ Đã duyệt <b>${escapeHtml(updated.display_name)}</b> (<code>${updated.telegram_user_id}</code>)${expText}.`,
          { parse_mode: "HTML" },
        );
        await ctx.answerCallbackQuery({ text: "Đã duyệt thành viên!" });

        const miniAppUrl = env.WORKER_URL?.trim();
        const welcomeKb =
          miniAppUrl && miniAppUrl.startsWith("https://")
            ? new InlineKeyboard().webApp("📱 Mở Sổ Mini App", miniAppUrl)
            : undefined;
        try {
          const trialLine = updated.expires_at
            ? `🎁 Bạn được tặng <b>30 ngày dùng thử miễn phí</b> (đến hết ngày <b>${formatDateShort(updated.expires_at)}</b>).`
            : "";
          await bot.api.sendMessage(
            updated.telegram_user_id,
            [
              "🎉 <b>Tài khoản của bạn đã được duyệt!</b>",
              ...(trialLine ? [trialLine] : []),
              "",
              "Bạn đã có sổ chi hộ &amp; công nợ hoàn toàn riêng biệt.",
              "• Nhắn tin tự nhiên để ghi sổ (VD: <code>chi hộ Minh 150k tiền cơm</code>)",
              "• Hoặc gửi ảnh hoá đơn để bot tự đọc số tiền &amp; ngày tháng",
              "• Mở <b>Mini App -> tab Cài đặt</b> để điền STK ngân hàng &amp; ảnh QR của bạn.",
            ].join("\n"),
            { parse_mode: "HTML", reply_markup: welcomeKb },
          );
        } catch (err) {
          console.error("Failed to send approval notice:", err);
        }
      } else {
        await ctx.editMessageText(
          `🔒 Đã từ chối / khoá <b>${escapeHtml(updated.display_name)}</b> (<code>${updated.telegram_user_id}</code>).`,
          { parse_mode: "HTML" },
        );
        await ctx.answerCallbackQuery({ text: "Đã khoá tài khoản." });
      }
      return;
    }

    // 0b. Member reports they transferred renewal fee: ren:paid
    if (action === "ren" && parts[1] === "paid") {
      const today = todayInVietnam(now);
      await notifyAdminOfRenewalTransfer({
        env,
        member: user,
        todayVn: today,
        fetchImpl: options.fetchImpl,
      });
      await ctx.answerCallbackQuery({
        text: "Đã báo quản trị viên! Tài khoản sẽ được cộng ngày ngay khi xác nhận.",
        show_alert: true,
      });
      return;
    }

    // 0c. Interactive Bill OCR completion callbacks:
    //     oc:k:<draftId>:<kind> | oc:p:<draftId>:<personId> | oc:en:<draftId>
    //     oc:ea:<draftId> | oc:sv:<draftId> | oc:at:<draftId> | oc:x:<draftId>
    if (action === "oc" && parts[1] && parts[2]) {
      const sub = parts[1];
      const draftId = parts[2];
      const draft = await getDraft(env.DB, ownerId, draftId, now);
      if (!draft || draft.type !== "ocr_pending") {
        await ctx.answerCallbackQuery({
          text: "Ảnh bill tạm đã hết hạn, vui lòng gửi lại ảnh.",
        });
        return;
      }

      if (sub === "x") {
        await deleteDraft(env.DB, ownerId, draftId);
        await ctx.editMessageText("Đã bỏ qua ảnh bill này.");
        await ctx.answerCallbackQuery({ text: "Đã bỏ qua." });
        return;
      }

      if (sub === "at") {
        await deleteDraft(env.DB, ownerId, draftId);
        const photoDraftId = await createDraft(
          env.DB,
          ownerId,
          {
            type: "photo",
            photo_file_id: draft.photo_file_id,
            source_update_id: draft.source_update_id,
          },
          PHOTO_DRAFT_TTL_SECONDS,
          now,
        );
        const recent = await getRecentEntries(env.DB, ownerId, 6);
        const quickTargets = [
          ...recent.filter((e) => !e.photo_file_id),
          ...recent.filter((e) => Boolean(e.photo_file_id)),
        ].slice(0, 4);
        const kb = new InlineKeyboard();
        for (const e of quickTargets) {
          const noteShort = e.note ? ` (${e.note.slice(0, 14)})` : "";
          kb.text(
            `📎 ${e.person_name.slice(0, 12)} • ${formatVnd(e.amount)}${noteShort}`,
            `ap:${photoDraftId}:${e.id}`,
          ).row();
        }
        await ctx.editMessageText(
          "📎 <b>Chọn 1 khoản đã ghi bên dưới để gắn ảnh bill vào:</b>",
          { parse_mode: "HTML", reply_markup: kb },
        );
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "k" && parts[3]) {
        const kind = parts[3] as EntryKind;
        const nextDraft = {
          ...draft,
          kind,
          awaiting_field:
            draft.people.length === 0
              ? ("person" as const)
              : !draft.note
                ? ("note" as const)
                : (null as null),
        };
        await updateDraft(env.DB, ownerId, draftId, nextDraft);
        const people = await listPeople(env.DB, ownerId);
        const rendered = renderOcrPendingView({
          draftId,
          draft: nextDraft,
          people,
          hasRecentEntries: false,
        });
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "p" && parts[3]) {
        const personId = Number(parts[3]);
        const person = await getPersonById(env.DB, ownerId, personId);
        if (!person) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy người này." });
          return;
        }
        const nextDraft = {
          ...draft,
          people: [person.name],
          awaiting_field: draft.note ? (null as null) : ("note" as const),
        };
        await ctx.answerCallbackQuery();
        if (nextDraft.note && nextDraft.kind && nextDraft.amount) {
          await commitOcrPendingDraft({
            ctx,
            ownerId,
            draftId,
            draft: nextDraft,
            editInPlace: true,
          });
          return;
        }
        await updateDraft(env.DB, ownerId, draftId, nextDraft);
        const people = await listPeople(env.DB, ownerId);
        const rendered = renderOcrPendingView({
          draftId,
          draft: nextDraft,
          people,
          hasRecentEntries: false,
        });
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        return;
      }

      if (sub === "en") {
        await updateDraft(env.DB, ownerId, draftId, {
          ...draft,
          awaiting_field: "note",
        });
        await ctx.answerCallbackQuery();
        await ctx.reply(
          "📝 Nhắn <b>nội dung</b> mới cho khoản bill này (nhắn <code>-</code> để bỏ trống, hoặc <code>huỷ</code> để thoát):",
          { parse_mode: "HTML" },
        );
        return;
      }

      if (sub === "ea") {
        await updateDraft(env.DB, ownerId, draftId, {
          ...draft,
          awaiting_field: "amount",
        });
        await ctx.answerCallbackQuery();
        await ctx.reply(
          "💰 Nhắn <b>số tiền</b> đúng cho bill này (VD: <code>185k</code>, <code>250000</code>, hoặc <code>huỷ</code>):",
          { parse_mode: "HTML" },
        );
        return;
      }

      if (sub === "sv") {
        await ctx.answerCallbackQuery();
        await commitOcrPendingDraft({
          ctx,
          ownerId,
          draftId,
          draft,
          editInPlace: true,
        });
        return;
      }
    }

    // 1. Undo card batch: u:<cardDraftId>
    if (action === "u" && parts[1]) {
      const draft = await getDraft(env.DB, ownerId, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      await softDeleteEntries(
        env.DB,
        ownerId,
        draft.entry_ids,
        now.toISOString(),
      );
      const entries = await getEntriesByIds(env.DB, ownerId, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
        undone: true,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã hoàn tác." });
      return;
    }

    // 2. Restore card batch: r:<cardDraftId>
    if (action === "r" && parts[1]) {
      const draft = await getDraft(env.DB, ownerId, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      await restoreEntries(env.DB, ownerId, draft.entry_ids);
      const entries = await getEntriesByIds(env.DB, ownerId, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
        undone: false,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã khôi phục." });
      return;
    }

    // 3. Flip direction: f:<cardDraftId>
    if (action === "f" && parts[1]) {
      const draft = await getDraft(env.DB, ownerId, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await flipEntries(env.DB, ownerId, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã đảo chiều." });
      return;
    }

    // 4. Open edit picker: e:<cardDraftId>
    if (action === "e" && parts[1]) {
      const draft = await getDraft(env.DB, ownerId, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await getEntriesByIds(env.DB, ownerId, draft.entry_ids);
      const rendered = renderEditPicker(entries, parts[1]);
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 5. Back to card: b:<cardDraftId>
    if (action === "b" && parts[1]) {
      const draft = await getDraft(env.DB, ownerId, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await getEntriesByIds(env.DB, ownerId, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 6. Open edit menu for entry: ei:<entryId>:<cardDraftId|0>
    if (action === "ei" && parts[1]) {
      const entryId = Number(parts[1]);
      const cardDraftId = parts[2] && parts[2] !== "0" ? parts[2] : null;
      const rows = await getEntriesByIds(env.DB, ownerId, [entryId]);
      const entry = rows[0];
      if (!entry || entry.deleted_at) {
        await ctx.answerCallbackQuery({ text: "Khoản này không còn tồn tại." });
        return;
      }
      const rendered = renderEntryEditMenu(entry, cardDraftId);
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 7. Edit field action: ef:<entryId>:<amt|note|per|flip|photo>:<cardDraftId|0>
    if (action === "ef" && parts[1] && parts[2]) {
      const entryId = Number(parts[1]);
      const field = parts[2];
      const cardDraftId = parts[3] && parts[3] !== "0" ? parts[3] : null;

      if (field === "photo") {
        const rows = await getEntriesByIds(env.DB, ownerId, [entryId]);
        const entry = rows[0];
        if (!entry || entry.deleted_at) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
          return;
        }
        await createDraft(
          env.DB,
          ownerId,
          {
            type: "attach_photo",
            entry_id: entryId,
            card_draft_id: cardDraftId,
          },
          PHOTO_DRAFT_TTL_SECONDS,
          now,
        );
        await ctx.answerCallbackQuery();
        await ctx.reply(
          `📷 Hãy gửi <b>ảnh bill</b> cho khoản ${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)} (hoặc nhắn <code>huỷ</code>):`,
          { parse_mode: "HTML" },
        );
        return;
      }

      if (field === "flip") {
        const flipped = await flipEntries(env.DB, ownerId, [entryId]);
        const entry = flipped[0];
        if (!entry) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
          return;
        }
        const rendered = renderEntryEditMenu(entry, cardDraftId);
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery({ text: "Đã đảo chiều." });
        return;
      }

      const fieldMap: Record<string, "amount" | "note" | "person"> = {
        amt: "amount",
        note: "note",
        per: "person",
      };
      const mapped = fieldMap[field];
      if (!mapped) {
        await ctx.answerCallbackQuery();
        return;
      }

      await createDraft(
        env.DB,
        ownerId,
        {
          type: "edit_input",
          entry_id: entryId,
          card_draft_id: cardDraftId,
          field: mapped,
        },
        300,
        now,
      );

      const promptByField: Record<"amount" | "note" | "person", string> = {
        amount:
          "💰 Nhập <b>số tiền mới</b> (VD: <code>75k</code>, <code>150000</code>, <code>1tr2</code>) hoặc nhắn <code>huỷ</code>:",
        note: "📝 Nhập <b>ghi chú mới</b> (nhắn <code>-</code> để xoá ghi chú, hoặc <code>huỷ</code>):",
        person: "👤 Nhập <b>tên người mới</b> (hoặc nhắn <code>huỷ</code>):",
      };

      await ctx.answerCallbackQuery();
      await ctx.reply(promptByField[mapped], { parse_mode: "HTML" });
      return;
    }

    // 8. Soft delete single entry: hd:<entryId>
    if (action === "hd" && parts[1]) {
      const entryId = Number(parts[1]);
      await softDeleteEntries(env.DB, ownerId, [entryId], now.toISOString());
      const rows = await getEntriesByIds(env.DB, ownerId, [entryId]);
      const entry = rows[0];
      const kb = new InlineKeyboard().text("♻️ Khôi phục", `hr:${entryId}`);
      const label = entry
        ? `<s>${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)}</s>`
        : `#${entryId}`;
      await ctx.editMessageText(`🗑️ <b>Đã xoá giao dịch</b>\n\n• ${label}`, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
      await ctx.answerCallbackQuery({ text: "Đã xoá." });
      return;
    }

    // 9. Restore single entry: hr:<entryId>
    if (action === "hr" && parts[1]) {
      const entryId = Number(parts[1]);
      await restoreEntries(env.DB, ownerId, [entryId]);
      const rows = await getEntriesByIds(env.DB, ownerId, [entryId]);
      const entry = rows[0];
      if (!entry) {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
        return;
      }
      const cardDraftId = await createDraft(
        env.DB,
        ownerId,
        { type: "card", entry_ids: [entry.id], new_person_ids: [] },
        CARD_DRAFT_TTL_SECONDS,
        now,
      );
      const rendered = renderSavedCard({ entries: [entry], cardDraftId });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã khôi phục." });
      return;
    }

    // 10. Clarification responses: c:<draftId>:<subaction>:<value>
    if (action === "c" && parts[1] && parts[2]) {
      const draftId = parts[1];
      const sub = parts[2];
      const val = parts[3];

      const draft = await getDraft(env.DB, ownerId, draftId, now);
      if (!draft || draft.type !== "clarify") {
        await ctx.answerCallbackQuery({ text: "Yêu cầu này đã hết hạn." });
        return;
      }

      if (sub === "x") {
        await deleteDraft(env.DB, ownerId, draftId);
        await ctx.editMessageText("❌ Đã huỷ, không lưu giao dịch nào.");
        await ctx.answerCallbackQuery({ text: "Đã huỷ." });
        return;
      }

      const [people, aliases] = await Promise.all([
        listPeople(env.DB, ownerId),
        listAliases(env.DB, ownerId),
      ]);

      const currentEval = evaluateDraftPipeline({
        items: draft.items,
        people,
        aliases,
        photoFileId: draft.photo_file_id,
        sourceUpdateId: draft.source_update_id,
        isBankNotification: draft.is_bank_notification,
        confirmedBank: draft.confirmed_bank,
      });

      if (currentEval.status === "clarify") {
        const q = currentEval.question;

        if (sub === "k" && q.kind === "pick_direction" && val) {
          const validKinds: EntryKind[] = [
            "lend",
            "borrow",
            "payment_in",
            "payment_out",
          ];
          if (validKinds.includes(val as EntryKind)) {
            draft.items[q.itemIndex]!.kind = val as EntryKind;
          }
        } else if (sub === "s" && q.kind === "pick_split_include_me") {
          draft.items[q.itemIndex]!.include_me = val === "1";
        } else if (sub === "p" && q.kind === "pick_similar_person" && val) {
          const chosenId = Number(val);
          const chosenPerson = people.find((p) => p.id === chosenId);
          if (chosenPerson) {
            const item = draft.items[q.itemIndex]!;
            item.resolved_people = item.resolved_people ?? [];
            item.resolved_people[q.personIndex] = {
              input_name: q.inputName,
              person_id: chosenPerson.id,
              display_name: chosenPerson.name,
              save_alias: true,
            };
          }
        } else if (sub === "pn" && q.kind === "pick_similar_person") {
          const item = draft.items[q.itemIndex]!;
          item.resolved_people = item.resolved_people ?? [];
          item.resolved_people[q.personIndex] = {
            input_name: q.inputName,
            person_id: null,
            display_name: q.inputName,
            force_new: true,
          };
        } else if (sub === "b" && q.kind === "confirm_bank") {
          if (val === "flip") {
            for (const item of draft.items) {
              if (item.kind) {
                item.kind = flipKind(item.kind);
              }
            }
          }
          draft.confirmed_bank = true;
        }
      }

      await ctx.answerCallbackQuery();
      await advanceClarifyOrCommit({
        ctx,
        ownerId,
        draftId,
        payload: draft,
        people,
        aliases,
        editInPlace: true,
      });
      return;
    }

    // 11. Retry failed AI parse: rt:<draftId>
    if (action === "rt" && parts[1]) {
      const draftId = parts[1];
      const draft = await getDraft(env.DB, ownerId, draftId, now);
      if (!draft || draft.type !== "retry") {
        await ctx.answerCallbackQuery({ text: "Yêu cầu thử lại đã hết hạn." });
        return;
      }
      await deleteDraft(env.DB, ownerId, draftId);
      await ctx.answerCallbackQuery({ text: "Đang thử lại..." });
      await processTextMessage(
        ctx,
        draft.raw_text,
        draft.photo_file_id,
        false,
        true,
      );
      return;
    }

    // 12. Settlement picker & issuance: st:list | st:p:<personId> | st:m:<personId>:<all|YYYY-MM>
    if (action === "st" && parts[1]) {
      const sub = parts[1];
      if (sub === "list") {
        const balances = await getOpenBalances(env.DB, ownerId);
        const rendered = renderSettlementPersonPicker(balances);
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "p" && parts[2]) {
        const personId = Number(parts[2]);
        const person = await getPersonById(env.DB, ownerId, personId);
        if (!person) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy người này." });
          return;
        }
        const months = await getOpenMonthsForPerson(env.DB, ownerId, personId);
        const rendered = renderSettlementMonthPicker({
          personId: person.id,
          personName: person.name,
          months,
        });
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "m" && parts[2] && parts[3]) {
        const personId = Number(parts[2]);
        const month = parts[3] === "all" ? null : parts[3];
        const detail = await issueSettlement(
          env.DB,
          ownerId,
          personId,
          month,
          now.toISOString(),
        );
        if (!detail) {
          await ctx.answerCallbackQuery({
            text: "Không có khoản mở nào trong kỳ này.",
          });
          return;
        }

        const bank = userToBankConfig(user);
        const invoice = renderInvoice(
          detail,
          bank,
          getUserStaticQrPageUrl(env, user),
        );

        await ctx.answerCallbackQuery({
          text: `Đã tạo phiếu #${detail.settlement.id}`,
        });

        try {
          await ctx.editMessageText(
            `🧾 Đã xuất <b>Phiếu đối soát #${detail.settlement.id}</b> cho <b>${escapeHtml(detail.settlement.person_name)}</b> (${escapeHtml(formatPeriodLabel(detail.settlement.month))}).`,
            { parse_mode: "HTML" },
          );
        } catch {
          // Ignore if triggered from a photo message
        }

        if (invoice.telegramQrPhotoUrl) {
          if (invoice.splitRequired) {
            await ctx.reply(invoice.fullTextHtml, { parse_mode: "HTML" });
            await ctx.replyWithPhoto(invoice.telegramQrPhotoUrl, {
              caption: invoice.shortCaptionHtml,
              parse_mode: "HTML",
              reply_markup: invoice.reply_markup,
            });
          } else {
            await ctx.replyWithPhoto(invoice.telegramQrPhotoUrl, {
              caption: invoice.fullTextHtml,
              parse_mode: "HTML",
              reply_markup: invoice.reply_markup,
            });
          }
        } else {
          await ctx.reply(invoice.fullTextHtml, {
            parse_mode: "HTML",
            reply_markup: invoice.reply_markup,
          });
        }
        return;
      }
    }

    // 13. Mark settlement paid: sp:<settlementId>
    if (action === "sp" && parts[1]) {
      const settlementId = Number(parts[1]);
      const result = await markSettlementPaid(
        env.DB,
        ownerId,
        settlementId,
        now.toISOString(),
      );

      if (result.status === "not_found") {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy phiếu này." });
        return;
      }
      if (result.status === "already_paid") {
        await ctx.answerCallbackQuery({
          text: "Phiếu này đã được đánh dấu thanh toán trước đó.",
        });
        return;
      }
      if (result.status === "already_void") {
        await ctx.answerCallbackQuery({ text: "Phiếu này đã bị huỷ trước đó." });
        return;
      }

      const s = result.detail.settlement;
      const isPhotoMsg = Boolean(
        (ctx.callbackQuery.message as { photo?: unknown[] } | undefined)?.photo
          ?.length,
      );

      if (result.status === "voided_stale") {
        const monthToken = s.month ?? "all";
        const kb = new InlineKeyboard().text(
          "🔄 Xuất lại phiếu mới",
          `st:m:${s.person_id}:${monthToken}`,
        );
        const text = [
          `⚠️ <b>Phiếu #${s.id} đã tự động huỷ</b>`,
          escapeHtml(result.reason),
          "Hãy bấm nút bên dưới để tạo lại phiếu đối soát mới nhất.",
        ].join("\n");

        if (isPhotoMsg) {
          await ctx.editMessageCaption({
            caption: text,
            parse_mode: "HTML",
            reply_markup: kb,
          });
        } else {
          await ctx.editMessageText(text, {
            parse_mode: "HTML",
            reply_markup: kb,
          });
        }
        await ctx.answerCallbackQuery({
          text: "Phiếu đã lỗi thời và được huỷ tự động.",
        });
        return;
      }

      const paidSummary = [
        `✅ <b>ĐÃ THANH TOÁN — Phiếu #${s.id}</b>`,
        `👤 ${escapeHtml(s.person_name)} • ${escapeHtml(formatPeriodLabel(s.month))}`,
        `💰 Số tiền chốt: <b>${s.net >= 0 ? formatVnd(s.net) : `Bạn trả ${formatVnd(-s.net)}`}</b> (${result.detail.entries.length} khoản đã đóng)`,
      ].join("\n");

      if (isPhotoMsg) {
        await ctx.editMessageCaption({
          caption: paidSummary,
          parse_mode: "HTML",
        });
      } else {
        await ctx.editMessageText(paidSummary, { parse_mode: "HTML" });
      }
      await ctx.answerCallbackQuery({ text: "Đã chốt thanh toán thành công!" });
      return;
    }

    // 14. Void settlement: sv:<settlementId>
    if (action === "sv" && parts[1]) {
      const settlementId = Number(parts[1]);
      const { ok, detail } = await voidSettlement(
        env.DB,
        ownerId,
        settlementId,
      );
      if (!ok || !detail) {
        await ctx.answerCallbackQuery({
          text: "Phiếu này không thể huỷ (đã thanh toán hoặc đã huỷ).",
        });
        return;
      }
      const s = detail.settlement;
      const isPhotoMsg = Boolean(
        (ctx.callbackQuery.message as { photo?: unknown[] } | undefined)?.photo
          ?.length,
      );
      const voidText = [
        `❌ <b>ĐÃ HUỶ PHIẾU #${s.id}</b>`,
        `👤 ${escapeHtml(s.person_name)} — các giao dịch vẫn giữ trạng thái đang mở.`,
      ].join("\n");

      if (isPhotoMsg) {
        await ctx.editMessageCaption({
          caption: voidText,
          parse_mode: "HTML",
        });
      } else {
        await ctx.editMessageText(voidText, { parse_mode: "HTML" });
      }
      await ctx.answerCallbackQuery({ text: "Đã huỷ phiếu." });
      return;
    }

    // 15. View attached bill photo: ep:<entryId>
    if (action === "ep" && parts[1]) {
      const entryId = Number(parts[1]);
      const rows = await getEntriesByIds(env.DB, ownerId, [entryId]);
      const entry = rows[0];
      if (!entry || entry.deleted_at || !entry.photo_file_id) {
        await ctx.answerCallbackQuery({ text: "Khoản này chưa có ảnh bill." });
        return;
      }
      const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
      await ctx.answerCallbackQuery();
      await ctx.replyWithPhoto(entry.photo_file_id, {
        caption: `📎 <b>Ảnh bill</b> • ${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)}${notePart}`,
        parse_mode: "HTML",
      });
      return;
    }

    // 16. Quick-attach a sent photo draft: ap:<photoDraftId>:<entryId>
    if (action === "ap" && parts[1] && parts[2]) {
      const photoDraftId = parts[1];
      const entryId = Number(parts[2]);
      const draft = await getDraft(env.DB, ownerId, photoDraftId, now);
      if (!draft || draft.type !== "photo") {
        await ctx.answerCallbackQuery({
          text: "Ảnh tạm đã hết hạn, hãy gửi lại ảnh.",
        });
        return;
      }
      const updated = await updateEntry(env.DB, ownerId, entryId, {
        photo_file_id: draft.photo_file_id,
      });
      if (!updated) {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch này." });
        return;
      }
      await deleteDraft(env.DB, ownerId, photoDraftId);
      const notePart = updated.note ? ` — ${escapeHtml(updated.note)}` : "";
      await ctx.editMessageText(
        `✅ Đã gắn ảnh bill vào khoản:\n• ${formatEntryStatementHtml(updated.person_name, updated.kind, updated.amount)}${notePart} 📎`,
        { parse_mode: "HTML" },
      );
      await ctx.answerCallbackQuery({ text: "Đã gắn ảnh bill!" });
      return;
    }

    await ctx.answerCallbackQuery();
  });

  bot.catch((err) => {
    console.error("Core bot error:", err.error);
  });

  return bot;
}
