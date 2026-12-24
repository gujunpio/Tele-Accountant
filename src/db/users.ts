import {
  DEFAULT_DAILY_AI_LIMIT,
  DEFAULT_SUBSCRIPTION_DAYS,
  DEFAULT_SUBSCRIPTION_FEE_VND,
  type Env,
} from "../env";
import type { BankConfig } from "../invoice/vietqr";
import { todayInVietnam } from "../utils/format";

export type UserRole = "admin" | "user";
export type UserStatus = "pending" | "active" | "blocked";
export type UserPlan = "lifetime" | "trial" | "pro";

export interface UserProfile {
  telegram_user_id: number;
  display_name: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  plan: UserPlan;
  /** Vietnam date YYYY-MM-DD (inclusive end of day). NULL for lifetime/admin. */
  expires_at: string | null;
  last_reminder_date: string | null;
  bank_id: string;
  bank_account_no: string;
  bank_account_name: string;
  transfer_owner_name: string;
  static_qr_file_id: string | null;
  qr_slug: string | null;
  /** 0 = unlimited. */
  daily_ai_limit: number;
  created_at: string;
  updated_at: string;
}

export interface SubscriptionConfig {
  feeVnd: number;
  days: number;
}

const USER_SELECT_COLS = `
  telegram_user_id, display_name, username, role, status, plan,
  expires_at, last_reminder_date,
  bank_id, bank_account_no, bank_account_name, transfer_owner_name,
  static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at
`;

function generateQrSlug(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hydrateUser(row: UserProfile): UserProfile {
  return {
    ...row,
    telegram_user_id: Number(row.telegram_user_id),
    plan: (row.plan as UserPlan) || (row.role === "admin" ? "lifetime" : "trial"),
    expires_at: row.expires_at ?? null,
    last_reminder_date: row.last_reminder_date ?? null,
    daily_ai_limit: Number(row.daily_ai_limit ?? DEFAULT_DAILY_AI_LIMIT),
  };
}

/** Add N calendar days to a YYYY-MM-DD date string. */
export function addDaysToIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, (m ?? 1) - 1, d ?? 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** Number of calendar days from `fromDate` to `toDate` (positive if toDate > fromDate). */
export function diffDaysIsoDate(toDate: string, fromDate: string): number {
  const [y1, m1, d1] = toDate.split("-").map(Number);
  const [y2, m2, d2] = fromDate.split("-").map(Number);
  const t1 = Date.UTC(y1!, (m1 ?? 1) - 1, d1 ?? 1);
  const t2 = Date.UTC(y2!, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((t1 - t2) / 86_400_000);
}

export function getDaysRemaining(
  user: Pick<UserProfile, "role" | "plan" | "expires_at">,
  todayVn: string,
): number | null {
  if (user.role === "admin" || user.plan === "lifetime" || !user.expires_at) {
    return null;
  }
  return diffDaysIsoDate(user.expires_at, todayVn);
}

export function isSubscriptionExpired(
  user: Pick<UserProfile, "role" | "plan" | "expires_at">,
  todayVn: string,
): boolean {
  const daysLeft = getDaysRemaining(user, todayVn);
  return daysLeft !== null && daysLeft < 0;
}

export function getAdminUserId(env: Env): number | null {
  const raw = env.ALLOWED_TELEGRAM_USER_ID?.trim();
  if (!raw) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function userToBankConfig(user: UserProfile): BankConfig | null {
  const bankId = user.bank_id.trim();
  const accountNo = user.bank_account_no.trim();
  const accountName = user.bank_account_name.trim();
  if (!bankId || !accountNo || !accountName) {
    return null;
  }
  return {
    bankId,
    accountNo,
    accountName,
    transferOwnerName: user.transfer_owner_name.trim() || undefined,
  };
}

export async function getAdminBankConfig(
  db: D1Database,
  env: Env,
): Promise<BankConfig | null> {
  const adminId = getAdminUserId(env);
  if (adminId) {
    const admin = await getUserById(db, adminId);
    if (admin) {
      const fromProfile = userToBankConfig(admin);
      if (fromProfile) return fromProfile;
    }
  }
  const bankId = env.BANK_ID?.trim() ?? "";
  const accountNo = env.BANK_ACCOUNT_NO?.trim() ?? "";
  const accountName = env.BANK_ACCOUNT_NAME?.trim() ?? "";
  if (!bankId || !accountNo || !accountName) return null;
  return { bankId, accountNo, accountName };
}

export async function getUserById(
  db: D1Database,
  telegramUserId: number,
): Promise<UserProfile | null> {
  const row = await db
    .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE telegram_user_id = ?`)
    .bind(telegramUserId)
    .first<UserProfile>();
  return row ? hydrateUser(row) : null;
}

export async function getUserByQrSlug(
  db: D1Database,
  slug: string,
): Promise<UserProfile | null> {
  const row = await db
    .prepare(
      `SELECT ${USER_SELECT_COLS} FROM users WHERE qr_slug = ? AND status = 'active'`,
    )
    .bind(slug.trim())
    .first<UserProfile>();
  return row ? hydrateUser(row) : null;
}

/**
 * Ensure the configured admin user exists in `users` (pre-seeded with env bank/QR secrets)
 * and automatically claims any legacy single-tenant rows with owner_user_id = 0.
 */
export async function ensureAdminBootstrapped(
  db: D1Database,
  env: Env,
  nowIso: string = new Date().toISOString(),
): Promise<UserProfile | null> {
  const adminId = getAdminUserId(env);
  if (!adminId) return null;

  let admin = await getUserById(db, adminId);
  if (!admin) {
    const bankId = env.BANK_ID?.trim() ?? "";
    const bankAccountNo = env.BANK_ACCOUNT_NO?.trim() ?? "";
    const bankAccountName = env.BANK_ACCOUNT_NAME?.trim() ?? "";
    const staticQrFileId = env.STATIC_QR_FILE_ID?.trim() || null;

    await db
      .prepare(
        `INSERT OR IGNORE INTO users
          (telegram_user_id, display_name, username, role, status, plan, expires_at,
           bank_id, bank_account_no, bank_account_name, transfer_owner_name,
           static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at)
         VALUES (?, 'Admin', '', 'admin', 'active', 'lifetime', NULL, ?, ?, ?, '', ?, ?, 0, ?, ?)`,
      )
      .bind(
        adminId,
        bankId,
        bankAccountNo,
        bankAccountName,
        staticQrFileId,
        generateQrSlug(),
        nowIso,
        nowIso,
      )
      .run();

    admin = await getUserById(db, adminId);
  } else if (
    admin.role !== "admin" ||
    admin.status !== "active" ||
    admin.plan !== "lifetime"
  ) {
    await db
      .prepare(
        `UPDATE users
            SET role = 'admin', status = 'active', plan = 'lifetime', expires_at = NULL, updated_at = ?
          WHERE telegram_user_id = ?`,
      )
      .bind(nowIso, adminId)
      .run();
    admin = await getUserById(db, adminId);
  }

  // Claim any pre-Phase-5 single-tenant rows (owner_user_id = 0) for admin
  const hasLegacy = await db
    .prepare(
      `SELECT 1 AS found FROM people WHERE owner_user_id = 0
       UNION ALL SELECT 1 FROM entries WHERE owner_user_id = 0
       UNION ALL SELECT 1 FROM settlements WHERE owner_user_id = 0
       LIMIT 1`,
    )
    .first<{ found: number }>();

  if (hasLegacy) {
    await db.batch([
      db
        .prepare("UPDATE people SET owner_user_id = ? WHERE owner_user_id = 0")
        .bind(adminId),
      db
        .prepare("UPDATE aliases SET owner_user_id = ? WHERE owner_user_id = 0")
        .bind(adminId),
      db
        .prepare(
          "UPDATE settlements SET owner_user_id = ? WHERE owner_user_id = 0",
        )
        .bind(adminId),
      db
        .prepare("UPDATE entries SET owner_user_id = ? WHERE owner_user_id = 0")
        .bind(adminId),
      db
        .prepare("UPDATE drafts SET owner_user_id = ? WHERE owner_user_id = 0")
        .bind(adminId),
    ]);
  }

  return admin;
}

export async function createPendingUser(
  db: D1Database,
  params: {
    telegramUserId: number;
    displayName: string;
    username: string;
  },
  nowIso: string = new Date().toISOString(),
): Promise<UserProfile> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO users
        (telegram_user_id, display_name, username, role, status, plan, expires_at,
         bank_id, bank_account_no, bank_account_name, transfer_owner_name,
         static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 'pending', 'trial', NULL, '', '', '', '', NULL, ?, ?, ?, ?)`,
    )
    .bind(
      params.telegramUserId,
      params.displayName.trim() || `User ${params.telegramUserId}`,
      params.username.trim(),
      generateQrSlug(),
      DEFAULT_DAILY_AI_LIMIT,
      nowIso,
      nowIso,
    )
    .run();

  const user = await getUserById(db, params.telegramUserId);
  if (!user) throw new Error("Failed to create pending user.");
  return user;
}

export async function setUserStatus(
  db: D1Database,
  telegramUserId: number,
  status: UserStatus,
  nowIso: string = new Date().toISOString(),
  todayVn?: string,
): Promise<UserProfile | null> {
  const existing = await getUserById(db, telegramUserId);
  if (!existing) return null;
  const qrSlug = existing.qr_slug || generateQrSlug();
  const effectiveToday = todayVn ?? todayInVietnam(new Date(nowIso));

  let expiresAt = existing.expires_at;
  let plan: UserPlan = existing.plan;
  if (
    status === "active" &&
    existing.role !== "admin" &&
    existing.plan !== "lifetime" &&
    !expiresAt
  ) {
    const config = await getSubscriptionConfig(db);
    expiresAt = addDaysToIsoDate(effectiveToday, config.days);
    plan = "trial";
  }

  await db
    .prepare(
      `UPDATE users
          SET status = ?, qr_slug = ?, plan = ?, expires_at = ?, updated_at = ?
        WHERE telegram_user_id = ?`,
    )
    .bind(status, qrSlug, plan, expiresAt, nowIso, telegramUserId)
    .run();

  return await getUserById(db, telegramUserId);
}

/**
 * Extend a member's subscription by `days` starting from max(todayVn, current expires_at).
 */
export async function extendUserSubscription(
  db: D1Database,
  telegramUserId: number,
  days: number,
  nowIso: string = new Date().toISOString(),
  todayVn?: string,
): Promise<UserProfile | null> {
  const existing = await getUserById(db, telegramUserId);
  if (!existing) return null;
  if (existing.role === "admin") return existing;

  const effectiveToday = todayVn ?? todayInVietnam(new Date(nowIso));
  const baseDate =
    existing.expires_at && existing.expires_at >= effectiveToday
      ? existing.expires_at
      : effectiveToday;
  const newExpiresAt = addDaysToIsoDate(baseDate, days);
  const qrSlug = existing.qr_slug || generateQrSlug();

  await db
    .prepare(
      `UPDATE users
          SET status = 'active',
              plan = 'pro',
              expires_at = ?,
              last_reminder_date = NULL,
              qr_slug = ?,
              updated_at = ?
        WHERE telegram_user_id = ?`,
    )
    .bind(newExpiresAt, qrSlug, nowIso, telegramUserId)
    .run();

  return await getUserById(db, telegramUserId);
}

export async function markRenewalReminderSent(
  db: D1Database,
  telegramUserId: number,
  todayVn: string,
): Promise<void> {
  await db
    .prepare(
      "UPDATE users SET last_reminder_date = ? WHERE telegram_user_id = ?",
    )
    .bind(todayVn, telegramUserId)
    .run();
}

export async function getSubscriptionConfig(
  db: D1Database,
): Promise<SubscriptionConfig> {
  const rows = await db
    .prepare(
      "SELECT key, value FROM app_settings WHERE key IN ('subscription_fee_vnd', 'subscription_days')",
    )
    .all<{ key: string; value: string }>();

  let feeVnd = DEFAULT_SUBSCRIPTION_FEE_VND;
  let days = DEFAULT_SUBSCRIPTION_DAYS;
  for (const row of rows.results ?? []) {
    const n = Number(row.value);
    if (row.key === "subscription_fee_vnd" && Number.isFinite(n) && n >= 1000) {
      feeVnd = Math.round(n);
    } else if (
      row.key === "subscription_days" &&
      Number.isFinite(n) &&
      n >= 1 &&
      n <= 365
    ) {
      days = Math.round(n);
    }
  }
  return { feeVnd, days };
}

export async function updateSubscriptionConfig(
  db: D1Database,
  patch: { feeVnd?: number; days?: number },
  nowIso: string = new Date().toISOString(),
): Promise<SubscriptionConfig> {
  const stmts: D1PreparedStatement[] = [];
  if (patch.feeVnd !== undefined) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('subscription_fee_vnd', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(String(Math.round(patch.feeVnd)), nowIso),
    );
  }
  if (patch.days !== undefined) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO app_settings (key, value, updated_at) VALUES ('subscription_days', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .bind(String(Math.round(patch.days)), nowIso),
    );
  }
  if (stmts.length > 0) {
    await db.batch(stmts);
  }
  return await getSubscriptionConfig(db);
}

export async function updateUserProfileSettings(
  db: D1Database,
  telegramUserId: number,
  patch: {
    display_name?: string;
    bank_id?: string;
    bank_account_no?: string;
    bank_account_name?: string;
    transfer_owner_name?: string;
    static_qr_file_id?: string | null;
  },
  nowIso: string = new Date().toISOString(),
): Promise<UserProfile | null> {
  const sets: string[] = ["updated_at = ?"];
  const params: unknown[] = [nowIso];

  if (patch.display_name !== undefined) {
    sets.push("display_name = ?");
    params.push(patch.display_name.trim());
  }
  if (patch.bank_id !== undefined) {
    sets.push("bank_id = ?");
    params.push(patch.bank_id.trim().toUpperCase());
  }
  if (patch.bank_account_no !== undefined) {
    sets.push("bank_account_no = ?");
    params.push(patch.bank_account_no.trim());
  }
  if (patch.bank_account_name !== undefined) {
    sets.push("bank_account_name = ?");
    params.push(patch.bank_account_name.trim().toUpperCase());
  }
  if (patch.transfer_owner_name !== undefined) {
    sets.push("transfer_owner_name = ?");
    params.push(patch.transfer_owner_name.trim());
  }
  if (patch.static_qr_file_id !== undefined) {
    sets.push("static_qr_file_id = ?");
    params.push(patch.static_qr_file_id);
  }

  params.push(telegramUserId);
  await db
    .prepare(`UPDATE users SET ${sets.join(", ")} WHERE telegram_user_id = ?`)
    .bind(...params)
    .run();

  return await getUserById(db, telegramUserId);
}

export async function listAllUsers(db: D1Database): Promise<UserProfile[]> {
  const res = await db
    .prepare(
      `SELECT ${USER_SELECT_COLS}
         FROM users
        ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END,
                 CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
                 created_at DESC`,
    )
    .all<UserProfile>();
  return (res.results ?? []).map(hydrateUser);
}

export async function listActiveUsers(db: D1Database): Promise<UserProfile[]> {
  const res = await db
    .prepare(
      `SELECT ${USER_SELECT_COLS}
         FROM users
        WHERE status = 'active'
        ORDER BY telegram_user_id ASC`,
    )
    .all<UserProfile>();
  return (res.results ?? []).map(hydrateUser);
}

export async function getDailyAiUsage(
  db: D1Database,
  ownerUserId: number,
  usageDate: string,
): Promise<number> {
  const row = await db
    .prepare(
      "SELECT count FROM ai_usage WHERE owner_user_id = ? AND usage_date = ?",
    )
    .bind(ownerUserId, usageDate)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

export async function getMonthlyAiUsageMap(
  db: D1Database,
  yearMonth: string,
): Promise<Map<number, number>> {
  const res = await db
    .prepare(
      `SELECT owner_user_id, SUM(count) AS total
         FROM ai_usage
        WHERE usage_date LIKE ?
        GROUP BY owner_user_id`,
    )
    .bind(`${yearMonth}-%`)
    .all<{ owner_user_id: number; total: number }>();
  const map = new Map<number, number>();
  for (const row of res.results ?? []) {
    map.set(Number(row.owner_user_id), Number(row.total ?? 0));
  }
  return map;
}

/**
 * Check and record 1 AI call. When limit <= 0 (unlimited), always allows while still recording usage.
 */
export async function consumeDailyAiQuota(
  db: D1Database,
  ownerUserId: number,
  usageDate: string,
  limit: number,
): Promise<{ allowed: boolean; used: number; limit: number }> {
  const current = await getDailyAiUsage(db, ownerUserId, usageDate);
  if (limit > 0 && current >= limit) {
    return { allowed: false, used: current, limit };
  }
  await db
    .prepare(
      `INSERT INTO ai_usage (owner_user_id, usage_date, count)
       VALUES (?, ?, 1)
       ON CONFLICT(owner_user_id, usage_date)
       DO UPDATE SET count = count + 1`,
    )
    .bind(ownerUserId, usageDate)
    .run();
  return { allowed: true, used: current + 1, limit };
}
