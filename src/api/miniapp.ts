import { Hono } from "hono";
import { z } from "zod";
import {
  deletePersonIfUnused,
  getEntriesByIds,
  getOpenBalances,
  getOrCreatePerson,
  getPersonById,
  insertEntries,
  listPeopleWithCounts,
  mergePerson,
  renamePerson,
  restoreEntries,
  softDeleteEntries,
  updateEntry,
} from "../db/ledger";
import {
  computeTotals,
  getOpenEntriesForPerson,
  getOpenMonthsForPerson,
  getSettlementDetail,
  issueSettlement,
  markSettlementPaid,
  voidSettlement,
} from "../db/settlements";
import {
  ensureAdminBootstrapped,
  extendUserSubscription,
  getDailyAiUsage,
  getDaysRemaining,
  getMonthlyAiUsageMap,
  getSubscriptionConfig,
  getUserById,
  isSubscriptionExpired,
  listAllUsers,
  setUserStatus,
  updateSubscriptionConfig,
  updateUserProfileSettings,
  userToBankConfig,
  type UserProfile,
} from "../db/users";
import type { Env } from "../env";
import {
  buildInvoiceKeyboard,
  buildTelegramQrPhotoUrl,
  buildTransferMemo,
  buildVietQrUrl,
  formatPeriodLabel,
} from "../invoice/vietqr";
import { computeEqualSplit } from "../ledger/split";
import {
  getMemberRenewalInfo,
  notifyAdminOfRenewalTransfer,
  notifyMemberSubscriptionExtended,
} from "../ledger/subscription";
import type { EntryRow, ResolvedEntryInput } from "../ledger/types";
import { formatDateShort, formatVnd, todayInVietnam } from "../utils/format";
import { escapeHtml } from "../utils/security";
import { verifyTelegramInitData } from "../utils/telegram-auth";
import { getUserStaticQrPageUrl } from "./static-qr";

export interface MiniAppApiOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const CreateEntriesBodySchema = z.object({
  kind: z.enum(["lend", "borrow", "payment_in", "payment_out"]),
  amount: z.number().int().positive(),
  amountIsTotal: z.boolean().default(true),
  split: z.enum(["none", "equal"]).default("none"),
  includeMe: z.boolean().default(true),
  personIds: z.array(z.number().int().positive()).default([]),
  newPersonNames: z.array(z.string().trim().min(1).max(60)).default([]),
  note: z.string().max(300).default(""),
  entryDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

const PatchEntryBodySchema = z.object({
  amount: z.number().int().positive().optional(),
  note: z.string().max(300).optional(),
  kind: z.enum(["lend", "borrow", "payment_in", "payment_out"]).optional(),
  entry_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  person_id: z.number().int().positive().optional(),
  photo_file_id: z.string().min(1).max(300).nullable().optional(),
});

const CreateSettlementBodySchema = z.object({
  personId: z.number().int().positive(),
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .nullable()
    .optional(),
});

const RenamePersonBodySchema = z.object({
  name: z.string().trim().min(1).max(60),
});

const MergePersonBodySchema = z.object({
  targetPersonId: z.number().int().positive(),
  rememberAlias: z.boolean().optional().default(false),
});

const UpdateSettingsBodySchema = z.object({
  display_name: z.string().trim().max(80).optional(),
  bank_id: z.string().trim().max(20).optional(),
  bank_account_no: z.string().trim().max(40).optional(),
  bank_account_name: z.string().trim().max(80).optional(),
  transfer_owner_name: z.string().trim().max(40).optional(),
});

const AdminStatusBodySchema = z.object({
  status: z.enum(["active", "blocked"]),
});

const AdminExtendBodySchema = z.object({
  days: z.number().int().min(1).max(365).default(30),
});

const AdminSubConfigBodySchema = z.object({
  feeVnd: z.number().int().min(1000).max(50_000_000).optional(),
  days: z.number().int().min(1).max(365).optional(),
});

async function getEntriesForPersonAll(
  db: D1Database,
  ownerUserId: number,
  personId: number,
  limit = 100,
): Promise<EntryRow[]> {
  const res = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.owner_user_id = ?
          AND e.person_id = ?
          AND e.deleted_at IS NULL
        ORDER BY CASE WHEN e.settlement_id IS NULL THEN 0 ELSE 1 END ASC,
                 e.entry_date DESC, e.id DESC
        LIMIT ?`,
    )
    .bind(ownerUserId, personId, limit)
    .all<EntryRow>();
  return res.results ?? [];
}

function serializeProfile(user: UserProfile, env: Env, todayVn: string) {
  const daysRemaining = getDaysRemaining(user, todayVn);
  return {
    telegram_user_id: user.telegram_user_id,
    display_name: user.display_name,
    username: user.username,
    role: user.role,
    status: user.status,
    plan: user.plan,
    expires_at: user.expires_at,
    days_remaining: daysRemaining,
    is_expired: isSubscriptionExpired(user, todayVn),
    bank_id: user.bank_id,
    bank_account_no: user.bank_account_no,
    bank_account_name: user.bank_account_name,
    transfer_owner_name: user.transfer_owner_name,
    has_static_qr: Boolean(user.static_qr_file_id),
    qr_slug: user.qr_slug,
    static_qr_url: getUserStaticQrPageUrl(env, user),
    daily_ai_limit: user.daily_ai_limit,
  };
}

function serializeTeamUsers(
  users: UserProfile[],
  monthlyUsage: Map<number, number>,
  todayVn: string,
) {
  return users.map((u) => ({
    telegram_user_id: u.telegram_user_id,
    display_name: u.display_name,
    username: u.username,
    role: u.role,
    status: u.status,
    plan: u.plan,
    expires_at: u.expires_at,
    days_remaining: getDaysRemaining(u, todayVn),
    is_expired: isSubscriptionExpired(u, todayVn),
    daily_ai_limit: u.daily_ai_limit,
    monthly_ai_used: monthlyUsage.get(u.telegram_user_id) ?? 0,
  }));
}

export function createMiniAppRouter(options: MiniAppApiOptions = {}) {
  const api = new Hono<{
    Bindings: Env;
    Variables: { user: UserProfile };
  }>();
  const nowFn = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;

  // Enforce Telegram initData HMAC + freshness + active membership on EVERY route
  api.use("*", async (c, next) => {
    const initData =
      c.req.header("X-Telegram-Init-Data") ??
      c.req.query("initData") ??
      undefined;

    const now = nowFn();
    const verified = await verifyTelegramInitData({
      initData,
      botToken: c.env.TELEGRAM_BOT_TOKEN,
      nowSeconds: Math.floor(now.getTime() / 1000),
    });

    if (!verified.ok) {
      return c.json({ ok: false, error: verified.error }, 401);
    }

    await ensureAdminBootstrapped(c.env.DB, c.env, now.toISOString());
    const user = await getUserById(c.env.DB, verified.data.user.id);
    if (!user || user.status !== "active") {
      return c.json(
        {
          ok: false,
          error:
            user?.status === "pending"
              ? "Tài khoản đang chờ quản trị viên duyệt."
              : "Tài khoản chưa được cấp quyền truy cập.",
        },
        401,
      );
    }

    c.set("user", user);
    await next();
  });

  // 1. Bootstrap screen data (1 API call)
  api.get("/bootstrap", async (c) => {
    const user = c.get("user");
    const ownerId = user.telegram_user_id;
    const today = todayInVietnam(nowFn());
    const yearMonth = today.slice(0, 7);

    const [people, balances, aiUsed, renewalInfo, teamUsers, monthlyUsage] =
      await Promise.all([
        listPeopleWithCounts(c.env.DB, ownerId),
        getOpenBalances(c.env.DB, ownerId),
        getDailyAiUsage(c.env.DB, ownerId, today),
        getMemberRenewalInfo({ db: c.env.DB, env: c.env, user, todayVn: today }),
        user.role === "admin" ? listAllUsers(c.env.DB) : Promise.resolve(null),
        user.role === "admin"
          ? getMonthlyAiUsageMap(c.env.DB, yearMonth)
          : Promise.resolve(new Map<number, number>()),
      ]);

    return c.json({
      ok: true,
      today,
      user: serializeProfile(user, c.env, today),
      aiUsage: { used: aiUsed, limit: user.daily_ai_limit },
      subscription: {
        feeVnd: renewalInfo.config.feeVnd,
        days: renewalInfo.config.days,
        memo: renewalInfo.memo,
        hasQr: Boolean(renewalInfo.telegramQrPhotoUrl),
        adminBank: renewalInfo.adminBank,
      },
      people,
      balances,
      bank: userToBankConfig(user),
      teamUsers: teamUsers
        ? serializeTeamUsers(teamUsers, monthlyUsage, today)
        : undefined,
    });
  });

  // 1a. Update current user's bank & profile settings
  api.patch("/settings", async (c) => {
    const user = c.get("user");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = UpdateSettingsBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Dữ liệu cài đặt không hợp lệ" }, 400);
    }

    const updated = await updateUserProfileSettings(
      c.env.DB,
      user.telegram_user_id,
      parsed.data,
      nowFn().toISOString(),
    );
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy tài khoản" }, 404);
    }

    return c.json({
      ok: true,
      user: serializeProfile(updated, c.env, todayInVietnam(nowFn())),
      bank: userToBankConfig(updated),
    });
  });

  // 1b. Upload user's own static QR photo
  api.post("/settings/static-qr", async (c) => {
    const user = c.get("user");
    const formData = await c.req.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") {
      return c.json({ ok: false, error: "Thiếu file ảnh QR tĩnh" }, 400);
    }

    const tgForm = new FormData();
    tgForm.append("chat_id", String(user.telegram_user_id));
    tgForm.append("photo", file, "qr-static.jpg");
    tgForm.append(
      "caption",
      "Đã cập nhật ảnh QR tĩnh của bạn để gắn link trên phiếu đối soát.",
    );
    tgForm.append("disable_notification", "true");

    const tgRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      { method: "POST", body: tgForm },
    );
    const tgJson = (await tgRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { photo?: Array<{ file_id: string }> };
      description?: string;
    };
    const photos = tgJson.result?.photo;
    const bestFileId = photos?.[photos.length - 1]?.file_id;
    if (!tgRes.ok || !tgJson.ok || !bestFileId) {
      return c.json(
        {
          ok: false,
          error: `Tải ảnh QR thất bại: ${tgJson.description ?? tgRes.status}`,
        },
        502,
      );
    }

    const updated = await updateUserProfileSettings(
      c.env.DB,
      user.telegram_user_id,
      { static_qr_file_id: bestFileId },
      nowFn().toISOString(),
    );
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy tài khoản" }, 404);
    }

    return c.json({
      ok: true,
      user: serializeProfile(updated, c.env, todayInVietnam(nowFn())),
    });
  });

  // 1c. Remove user's own static QR photo
  api.delete("/settings/static-qr", async (c) => {
    const user = c.get("user");
    const updated = await updateUserProfileSettings(
      c.env.DB,
      user.telegram_user_id,
      { static_qr_file_id: null },
      nowFn().toISOString(),
    );
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy tài khoản" }, 404);
    }
    return c.json({
      ok: true,
      user: serializeProfile(updated, c.env, todayInVietnam(nowFn())),
    });
  });

  // 1c2. Serve framed renewal VietQR PNG for the current member
  api.get("/subscription/qr-proxy", async (c) => {
    const user = c.get("user");
    const today = todayInVietnam(nowFn());
    const info = await getMemberRenewalInfo({
      db: c.env.DB,
      env: c.env,
      user,
      todayVn: today,
    });
    if (!info.telegramQrPhotoUrl) {
      return c.json({ ok: false, error: "Admin chưa cấu hình ngân hàng" }, 400);
    }
    const res = await fetchImpl(info.telegramQrPhotoUrl);
    if (!res.ok) {
      return c.json({ ok: false, error: "Không tải được ảnh QR" }, 502);
    }
    return new Response(res.body, {
      status: 200,
      headers: {
        "Content-Type": res.headers.get("Content-Type") || "image/png",
        "Cache-Control": "private, max-age=300",
      },
    });
  });

  // 1c3. Member reports renewal transfer from Mini App
  api.post("/subscription/notify-paid", async (c) => {
    const user = c.get("user");
    const today = todayInVietnam(nowFn());
    await notifyAdminOfRenewalTransfer({
      env: c.env,
      member: user,
      todayVn: today,
      fetchImpl,
    });
    return c.json({ ok: true });
  });

  // 1d. Admin: update team member status (approve / block)
  api.post("/admin/users/:id/status", async (c) => {
    const admin = c.get("user");
    if (admin.role !== "admin") {
      return c.json({ ok: false, error: "Chỉ quản trị viên mới có quyền này." }, 403);
    }

    const targetId = Number(c.req.param("id"));
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return c.json({ ok: false, error: "Invalid user ID" }, 400);
    }
    if (targetId === admin.telegram_user_id) {
      return c.json({ ok: false, error: "Không thể tự khoá tài khoản admin." }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = AdminStatusBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Trạng thái không hợp lệ" }, 400);
    }

    const now = nowFn();
    const today = todayInVietnam(now);
    const updated = await setUserStatus(
      c.env.DB,
      targetId,
      parsed.data.status,
      now.toISOString(),
      today,
    );
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy thành viên" }, 404);
    }

    // Notify approved user
    if (parsed.data.status === "active") {
      const miniAppUrl = c.env.WORKER_URL?.trim();
      const trialMsg = updated.expires_at
        ? `\n🎁 Bạn được tặng <b>30 ngày dùng thử miễn phí</b> (đến hết ${formatDateShort(updated.expires_at)}).`
        : "";
      try {
        await fetchImpl(
          `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: updated.telegram_user_id,
              text: `🎉 <b>Tài khoản Sổ Chi Hộ của bạn đã được duyệt!</b>${trialMsg}\nMở Mini App -> tab <b>Cài đặt</b> để điền STK ngân hàng của bạn hoặc nhắn tin tự nhiên để ghi sổ ngay.`,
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
      } catch {
        // Non-fatal
      }
    }

    const [teamUsers, monthlyUsage] = await Promise.all([
      listAllUsers(c.env.DB),
      getMonthlyAiUsageMap(c.env.DB, today.slice(0, 7)),
    ]);
    return c.json({
      ok: true,
      teamUsers: serializeTeamUsers(teamUsers, monthlyUsage, today),
    });
  });

  // 1d2. Admin: extend a member's subscription by N days
  api.post("/admin/users/:id/extend", async (c) => {
    const admin = c.get("user");
    if (admin.role !== "admin") {
      return c.json({ ok: false, error: "Chỉ quản trị viên mới có quyền này." }, 403);
    }

    const targetId = Number(c.req.param("id"));
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return c.json({ ok: false, error: "Invalid user ID" }, 400);
    }

    let rawBody: unknown = {};
    try {
      rawBody = await c.req.json();
    } catch {
      rawBody = {};
    }
    const parsed = AdminExtendBodySchema.safeParse(rawBody);
    const days = parsed.success ? parsed.data.days : 30;

    const now = nowFn();
    const today = todayInVietnam(now);
    const updated = await extendUserSubscription(
      c.env.DB,
      targetId,
      days,
      now.toISOString(),
      today,
    );
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy thành viên" }, 404);
    }

    try {
      await notifyMemberSubscriptionExtended({
        env: c.env,
        member: updated,
        daysAdded: days,
        fetchImpl,
      });
    } catch {
      // Non-fatal
    }

    const [teamUsers, monthlyUsage] = await Promise.all([
      listAllUsers(c.env.DB),
      getMonthlyAiUsageMap(c.env.DB, today.slice(0, 7)),
    ]);
    return c.json({
      ok: true,
      teamUsers: serializeTeamUsers(teamUsers, monthlyUsage, today),
    });
  });

  // 1d3. Admin: update subscription fee & cycle days
  api.patch("/admin/subscription-config", async (c) => {
    const admin = c.get("user");
    if (admin.role !== "admin") {
      return c.json({ ok: false, error: "Chỉ quản trị viên mới có quyền này." }, 403);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = AdminSubConfigBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Cấu hình mức duy trì không hợp lệ" }, 400);
    }

    const config = await updateSubscriptionConfig(
      c.env.DB,
      parsed.data,
      nowFn().toISOString(),
    );
    return c.json({ ok: true, config });
  });

  // 1e. Rename a person
  api.patch("/people/:id", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = RenamePersonBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Tên mới không hợp lệ" }, 400);
    }

    const res = await renamePerson(c.env.DB, ownerId, personId, parsed.data.name);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, person: res.person, people, balances });
  });

  // 1f. Merge a misidentified person into an existing person
  api.post("/people/:id/merge", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const sourceId = Number(c.req.param("id"));
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = MergePersonBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Thiếu người đích để gộp" }, 400);
    }

    const res = await mergePerson(
      c.env.DB,
      ownerId,
      sourceId,
      parsed.data.targetPersonId,
      parsed.data.rememberAlias,
    );
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, target: res.target, people, balances });
  });

  // 1g. Delete an unused person suggestion (0 active entries)
  api.delete("/people/:id", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    const res = await deletePersonIfUnused(c.env.DB, ownerId, personId);
    if (!res.ok) {
      return c.json(
        { ok: false, error: res.error, activeCount: res.activeCount },
        409,
      );
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, people, balances });
  });

  // 2. Person detail screen
  api.get("/people/:id/entries", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    const person = await getPersonById(c.env.DB, ownerId, personId);
    if (!person) {
      return c.json({ ok: false, error: "Person not found" }, 404);
    }

    const [entries, months] = await Promise.all([
      getEntriesForPersonAll(c.env.DB, ownerId, personId, 120),
      getOpenMonthsForPerson(c.env.DB, ownerId, personId),
    ]);
    const openEntries = entries.filter((e) => e.settlement_id === null);
    const totals = computeTotals(openEntries);

    return c.json({ ok: true, person, entries, months, totals });
  });

  // 3. Create 1..N entries
  api.post("/entries", async (c) => {
    const user = c.get("user");
    const ownerId = user.telegram_user_id;
    const today = todayInVietnam(nowFn());
    if (isSubscriptionExpired(user, today)) {
      return c.json(
        {
          ok: false,
          code: "SUBSCRIPTION_EXPIRED",
          error:
            "Gói sử dụng đã hết hạn. Vui lòng vào tab Cài đặt để lấy mã QR duy trì tiếp.",
        },
        402,
      );
    }
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = CreateEntriesBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: "Dữ liệu không hợp lệ", details: parsed.error.flatten() },
        400,
      );
    }

    const body = parsed.data;
    const targets: Array<{ personId: number | null; name: string }> = [];

    for (const pid of body.personIds) {
      const person = await getPersonById(c.env.DB, ownerId, pid);
      if (person) {
        targets.push({ personId: person.id, name: person.name });
      }
    }
    for (const rawName of body.newPersonNames) {
      const { person } = await getOrCreatePerson(c.env.DB, ownerId, rawName);
      if (!targets.some((t) => t.personId === person.id)) {
        targets.push({ personId: person.id, name: person.name });
      }
    }

    if (targets.length === 0) {
      return c.json(
        { ok: false, error: "Vui lòng chọn ít nhất một người." },
        400,
      );
    }

    const amounts =
      body.split === "equal" && body.amountIsTotal
        ? computeEqualSplit(body.amount, targets.length, body.includeMe)
        : targets.map(() => body.amount);

    const entryDate = body.entryDate ?? todayInVietnam(nowFn());
    const inputs: ResolvedEntryInput[] = [];
    for (let i = 0; i < targets.length; i++) {
      const amt = amounts[i] ?? 0;
      if (amt <= 0) continue;
      inputs.push({
        person_id: targets[i]!.personId,
        person_name: targets[i]!.name,
        kind: body.kind,
        amount: amt,
        note: body.note,
        entry_date: entryDate,
        photo_file_id: null,
        source_update_id: null,
      });
    }

    if (inputs.length === 0) {
      return c.json(
        { ok: false, error: "Số tiền sau khi chia phải lớn hơn 0đ." },
        400,
      );
    }

    const { entries } = await insertEntries(
      c.env.DB,
      ownerId,
      inputs,
      nowFn().toISOString(),
    );
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);

    return c.json({ ok: true, entries, people, balances }, 201);
  });

  // 4. Update entry
  api.patch("/entries/:id", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = PatchEntryBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Dữ liệu chỉnh sửa không hợp lệ" }, 400);
    }

    const updated = await updateEntry(c.env.DB, ownerId, entryId, parsed.data);
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, entry: updated, people, balances });
  });

  // 5. Soft delete entry
  api.delete("/entries/:id", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const changed = await softDeleteEntries(
      c.env.DB,
      ownerId,
      [entryId],
      nowFn().toISOString(),
    );
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, deleted: changed > 0, entryId, people, balances });
  });

  // 6. Restore entry
  api.post("/entries/:id/restore", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const changed = await restoreEntries(c.env.DB, ownerId, [entryId]);
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB, ownerId),
      getOpenBalances(c.env.DB, ownerId),
    ]);
    return c.json({ ok: true, restored: changed > 0, entryId, people, balances });
  });

  // 6b. View attached bill photo (strictly scoped to owner)
  api.get("/entries/:id/photo", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const rows = await getEntriesByIds(c.env.DB, ownerId, [entryId]);
    const entry = rows[0];
    if (!entry || entry.deleted_at || !entry.photo_file_id) {
      return c.json({ ok: false, error: "Chưa có ảnh bill cho khoản này" }, 404);
    }

    const getFileRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(entry.photo_file_id)}`,
    );
    const getFileJson = (await getFileRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { file_path?: string };
      description?: string;
    };
    const filePath = getFileJson.result?.file_path;
    if (!getFileRes.ok || !getFileJson.ok || !filePath) {
      return c.json(
        {
          ok: false,
          error: `Không tải được thông tin ảnh từ Telegram: ${getFileJson.description ?? getFileRes.status}`,
        },
        502,
      );
    }

    const fileRes = await fetchImpl(
      `https://api.telegram.org/file/bot${c.env.TELEGRAM_BOT_TOKEN}/${filePath}`,
    );
    if (!fileRes.ok) {
      return c.json({ ok: false, error: "Không tải được ảnh bill" }, 502);
    }

    const ext = filePath.split(".").pop()?.toLowerCase();
    const fallbackType =
      ext === "png"
        ? "image/png"
        : ext === "webp"
          ? "image/webp"
          : "image/jpeg";
    const contentType =
      fileRes.headers.get("Content-Type")?.startsWith("image/")
        ? fileRes.headers.get("Content-Type")!
        : fallbackType;

    const bytes = await fileRes.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  });

  // 6c. Upload / replace bill photo (sent to the entry owner's own private chat!)
  api.post("/entries/:id/photo", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const rows = await getEntriesByIds(c.env.DB, ownerId, [entryId]);
    const entry = rows[0];
    if (!entry || entry.deleted_at) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }

    const formData = await c.req.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") {
      return c.json({ ok: false, error: "Thiếu file ảnh bill" }, 400);
    }

    const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
    const caption = `📎 <b>Ảnh bill</b> cho khoản #${entry.id} • <b>${escapeHtml(entry.person_name)}</b> ${formatVnd(entry.amount)}${notePart}`;

    const tgForm = new FormData();
    tgForm.append("chat_id", String(ownerId));
    tgForm.append("photo", file, `bill-${entry.id}.jpg`);
    tgForm.append("caption", caption);
    tgForm.append("parse_mode", "HTML");
    tgForm.append("disable_notification", "true");

    const tgRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      { method: "POST", body: tgForm },
    );
    const tgJson = (await tgRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { photo?: Array<{ file_id: string }> };
      description?: string;
    };
    const photos = tgJson.result?.photo;
    const bestFileId = photos?.[photos.length - 1]?.file_id;
    if (!tgRes.ok || !tgJson.ok || !bestFileId) {
      return c.json(
        {
          ok: false,
          error: `Tải ảnh lên Telegram thất bại: ${tgJson.description ?? tgRes.status}`,
        },
        502,
      );
    }

    const updated = await updateEntry(c.env.DB, ownerId, entryId, {
      photo_file_id: bestFileId,
    });
    return c.json({ ok: true, entry: updated });
  });

  // 6d. Remove bill photo
  api.delete("/entries/:id/photo", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const updated = await updateEntry(c.env.DB, ownerId, entryId, {
      photo_file_id: null,
    });
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }
    return c.json({ ok: true, entry: updated });
  });

  // 7. Settlement preview
  api.get("/settlement/preview", async (c) => {
    const user = c.get("user");
    const ownerId = user.telegram_user_id;
    const personId = Number(c.req.query("personId"));
    const monthParam = c.req.query("month")?.trim() || null;
    const month =
      monthParam && monthParam !== "all" && /^\d{4}-\d{2}$/.test(monthParam)
        ? monthParam
        : null;

    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid personId" }, 400);
    }

    const person = await getPersonById(c.env.DB, ownerId, personId);
    if (!person) {
      return c.json({ ok: false, error: "Person not found" }, 404);
    }

    const [entries, months] = await Promise.all([
      getOpenEntriesForPerson(c.env.DB, ownerId, personId, month),
      getOpenMonthsForPerson(c.env.DB, ownerId, personId),
    ]);
    const totals = computeTotals(entries);
    const bank = userToBankConfig(user);
    const previewMemo =
      totals.net > 0 ? buildTransferMemo(person.name, bank) : null;

    return c.json({
      ok: true,
      person,
      month,
      periodLabel: formatPeriodLabel(month),
      months,
      entries,
      totals,
      bank,
      previewMemo,
      vietQrUrl:
        totals.net > 0 && bank && previewMemo
          ? buildVietQrUrl({ bank, amount: totals.net, memo: previewMemo })
          : null,
    });
  });

  // 8. Issue settlement
  api.post("/settlements", async (c) => {
    const user = c.get("user");
    const ownerId = user.telegram_user_id;
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = CreateSettlementBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Dữ liệu không hợp lệ" }, 400);
    }

    const detail = await issueSettlement(
      c.env.DB,
      ownerId,
      parsed.data.personId,
      parsed.data.month ?? null,
      nowFn().toISOString(),
    );
    if (!detail) {
      return c.json(
        { ok: false, error: "Không có khoản công nợ mở nào trong kỳ đã chọn." },
        400,
      );
    }

    const bank = userToBankConfig(user);
    const memo =
      detail.settlement.net > 0
        ? buildTransferMemo(detail.settlement.person_name, bank)
        : null;

    return c.json(
      {
        ok: true,
        settlement: detail.settlement,
        entries: detail.entries,
        totals: detail.totals,
        periodLabel: formatPeriodLabel(detail.settlement.month),
        bank,
        memo,
        vietQrUrl:
          detail.settlement.net > 0 && bank && memo
            ? buildVietQrUrl({ bank, amount: detail.settlement.net, memo })
            : null,
      },
      201,
    );
  });

  // 9. Same-origin QR PNG proxy using the logged-in user's own bank config
  api.get("/qr-proxy", async (c) => {
    const user = c.get("user");
    const bank = userToBankConfig(user);
    if (!bank) {
      return c.json({ ok: false, error: "Chưa cấu hình tài khoản ngân hàng" }, 400);
    }
    const amount = Number(c.req.query("amount"));
    const memo = (c.req.query("memo") ?? buildTransferMemo("", bank)).slice(0, 50);
    if (!Number.isFinite(amount) || amount <= 0) {
      return c.json({ ok: false, error: "Invalid amount" }, 400);
    }

    const qrPngUrl = buildTelegramQrPhotoUrl({ bank, amount, memo });
    const upstream = await fetchImpl(qrPngUrl);
    if (!upstream.ok) {
      return c.json({ ok: false, error: "Could not fetch QR image" }, 502);
    }

    const bytes = await upstream.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "image/png",
        "Cache-Control": "private, max-age=300",
      },
    });
  });

  // 10. Upload canvas PNG invoice and send to the logged-in user's own Telegram chat
  api.post("/settlements/:id/send-image", async (c) => {
    const user = c.get("user");
    const ownerId = user.telegram_user_id;
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }

    const detail = await getSettlementDetail(c.env.DB, ownerId, settlementId);
    if (!detail) {
      return c.json({ ok: false, error: "Không tìm thấy phiếu đối soát" }, 404);
    }

    const formData = await c.req.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") {
      return c.json({ ok: false, error: "Thiếu ảnh phiếu PNG" }, 400);
    }

    const s = detail.settlement;
    const summaryLine =
      s.net > 0
        ? `${escapeHtml(s.person_name)} chuyển bạn <b>${formatVnd(s.net)}</b>`
        : s.net < 0
          ? `Bạn cần trả <b>${escapeHtml(s.person_name)}</b> <b>${formatVnd(-s.net)}</b>`
          : `Đã cân bằng <b>0đ</b>`;

    const staticQrUrl = s.net > 0 ? getUserStaticQrPageUrl(c.env, user) : null;
    const captionLines = [
      `🧾 <b>Phiếu đối soát #${s.id}</b> — ${escapeHtml(formatPeriodLabel(s.month))}`,
      `💰 ${summaryLine}`,
    ];
    if (staticQrUrl) {
      captionLines.push(
        `💡 Muốn chuyển số tiền khác? <a href="${escapeHtml(staticQrUrl)}">Tải mã QR tĩnh tại đây</a>`,
      );
    }
    const caption = captionLines.join("\n");

    const tgForm = new FormData();
    tgForm.append("chat_id", String(ownerId));
    tgForm.append("photo", file, `phieu-doi-soat-${s.id}.png`);
    tgForm.append("caption", caption);
    tgForm.append("parse_mode", "HTML");
    if (s.status === "issued") {
      tgForm.append("reply_markup", JSON.stringify(buildInvoiceKeyboard(s.id)));
    }

    const tgRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      { method: "POST", body: tgForm },
    );
    const tgJson = (await tgRes.json()) as {
      ok?: boolean;
      description?: string;
    };
    if (!tgRes.ok || !tgJson.ok) {
      return c.json(
        {
          ok: false,
          error: `Telegram sendPhoto lỗi: ${tgJson.description ?? tgRes.status}`,
        },
        502,
      );
    }

    return c.json({ ok: true, settlementId: s.id });
  });

  // 11. Mark settlement paid
  api.post("/settlements/:id/pay", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }
    const result = await markSettlementPaid(
      c.env.DB,
      ownerId,
      settlementId,
      nowFn().toISOString(),
    );
    const balances = await getOpenBalances(c.env.DB, ownerId);
    return c.json({ ok: result.status === "paid", result, balances });
  });

  // 12. Void settlement
  api.post("/settlements/:id/void", async (c) => {
    const ownerId = c.get("user").telegram_user_id;
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }
    const res = await voidSettlement(c.env.DB, ownerId, settlementId);
    const balances = await getOpenBalances(c.env.DB, ownerId);
    return c.json({ ok: res.ok, detail: res.detail, balances });
  });

  return api;
}
