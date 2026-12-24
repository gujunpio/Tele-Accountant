import { DEFAULT_DAILY_AI_LIMIT, type Env } from "../env";
import type { BankConfig } from "../invoice/vietqr";

export type UserRole = "admin" | "user";
export type UserStatus = "pending" | "active" | "blocked";

export interface UserProfile {
  telegram_user_id: number;
  display_name: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  bank_id: string;
  bank_account_no: string;
  bank_account_name: string;
  transfer_owner_name: string;
  static_qr_file_id: string | null;
  qr_slug: string | null;
  daily_ai_limit: number;
  created_at: string;
  updated_at: string;
}

function generateQrSlug(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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

export async function getUserById(
  db: D1Database,
  telegramUserId: number,
): Promise<UserProfile | null> {
  const row = await db
    .prepare(
      `SELECT telegram_user_id, display_name, username, role, status,
              bank_id, bank_account_no, bank_account_name, transfer_owner_name,
              static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at
         FROM users
        WHERE telegram_user_id = ?`,
    )
    .bind(telegramUserId)
    .first<UserProfile>();
  if (!row) return null;
  return {
    ...row,
    telegram_user_id: Number(row.telegram_user_id),
    daily_ai_limit: Number(row.daily_ai_limit ?? DEFAULT_DAILY_AI_LIMIT),
  };
}

export async function getUserByQrSlug(
  db: D1Database,
  slug: string,
): Promise<UserProfile | null> {
  const row = await db
    .prepare(
      `SELECT telegram_user_id, display_name, username, role, status,
              bank_id, bank_account_no, bank_account_name, transfer_owner_name,
              static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at
         FROM users
        WHERE qr_slug = ? AND status = 'active'`,
    )
    .bind(slug.trim())
    .first<UserProfile>();
  if (!row) return null;
  return {
    ...row,
    telegram_user_id: Number(row.telegram_user_id),
    daily_ai_limit: Number(row.daily_ai_limit ?? DEFAULT_DAILY_AI_LIMIT),
  };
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
          (telegram_user_id, display_name, username, role, status,
           bank_id, bank_account_no, bank_account_name, transfer_owner_name,
           static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at)
         VALUES (?, 'Admin', '', 'admin', 'active', ?, ?, ?, '', ?, ?, 500, ?, ?)`,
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
  } else if (admin.role !== "admin" || admin.status !== "active") {
    await db
      .prepare(
        "UPDATE users SET role = 'admin', status = 'active', updated_at = ? WHERE telegram_user_id = ?",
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
        (telegram_user_id, display_name, username, role, status,
         bank_id, bank_account_no, bank_account_name, transfer_owner_name,
         static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 'pending', '', '', '', '', NULL, ?, ?, ?, ?)`,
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
): Promise<UserProfile | null> {
  const existing = await getUserById(db, telegramUserId);
  if (!existing) return null;
  const qrSlug = existing.qr_slug || generateQrSlug();

  await db
    .prepare(
      "UPDATE users SET status = ?, qr_slug = ?, updated_at = ? WHERE telegram_user_id = ?",
    )
    .bind(status, qrSlug, nowIso, telegramUserId)
    .run();

  return await getUserById(db, telegramUserId);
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
      `SELECT telegram_user_id, display_name, username, role, status,
              bank_id, bank_account_no, bank_account_name, transfer_owner_name,
              static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at
         FROM users
        ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END,
                 CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
                 created_at DESC`,
    )
    .all<UserProfile>();
  return (res.results ?? []).map((row) => ({
    ...row,
    telegram_user_id: Number(row.telegram_user_id),
    daily_ai_limit: Number(row.daily_ai_limit ?? DEFAULT_DAILY_AI_LIMIT),
  }));
}

export async function listActiveUsers(db: D1Database): Promise<UserProfile[]> {
  const res = await db
    .prepare(
      `SELECT telegram_user_id, display_name, username, role, status,
              bank_id, bank_account_no, bank_account_name, transfer_owner_name,
              static_qr_file_id, qr_slug, daily_ai_limit, created_at, updated_at
         FROM users
        WHERE status = 'active'
        ORDER BY telegram_user_id ASC`,
    )
    .all<UserProfile>();
  return (res.results ?? []).map((row) => ({
    ...row,
    telegram_user_id: Number(row.telegram_user_id),
    daily_ai_limit: Number(row.daily_ai_limit ?? DEFAULT_DAILY_AI_LIMIT),
  }));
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

/**
 * Atomically check and consume 1 AI call from the user's daily quota.
 */
export async function consumeDailyAiQuota(
  db: D1Database,
  ownerUserId: number,
  usageDate: string,
  limit: number,
): Promise<{ allowed: boolean; used: number; limit: number }> {
  const current = await getDailyAiUsage(db, ownerUserId, usageDate);
  if (current >= limit) {
    return { allowed: false, used: current, limit };
  }
  await db
    .prepare(
      `INSERT INTO ai_usage (owner_user_id, usage_date, count)
       VALUES (?, ?, 1)
       ON CONFLICT(owner_user_id, usage_date) DO UPDATE SET count = count + 1`,
    )
    .bind(ownerUserId, usageDate)
    .run();
  return { allowed: true, used: current + 1, limit };
}
