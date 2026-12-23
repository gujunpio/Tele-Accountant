import { timingSafeEqual } from "./security";

export interface TelegramWebAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface VerifiedInitData {
  user: TelegramWebAppUser;
  authDate: number;
  queryId?: string;
}

export type InitDataVerifyResult =
  | { ok: true; data: VerifiedInitData }
  | { ok: false; error: string };

const encoder = new TextEncoder();

async function hmacSha256(
  keyBytes: Uint8Array,
  message: string,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    encoder.encode(message),
  );
  return new Uint8Array(sig);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Compute Telegram Mini App initData HMAC-SHA256 hash.
 * Spec: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export async function computeTelegramInitDataHash(
  dataCheckString: string,
  botToken: string,
): Promise<string> {
  const secretKey = await hmacSha256(encoder.encode("WebAppData"), botToken);
  const signature = await hmacSha256(secretKey, dataCheckString);
  return toHex(signature);
}

/**
 * Verify Telegram WebApp initData signature, auth_date freshness, and single-owner user ID.
 */
export async function verifyTelegramInitData(params: {
  initData: string | null | undefined;
  botToken: string | undefined;
  allowedUserId: string | undefined;
  maxAgeSeconds?: number;
  nowSeconds?: number;
}): Promise<InitDataVerifyResult> {
  const raw = params.initData?.trim();
  if (!raw) {
    return { ok: false, error: "Missing initData" };
  }
  if (!params.botToken?.trim()) {
    return { ok: false, error: "Bot token not configured" };
  }
  const allowedId = params.allowedUserId?.trim();
  if (!allowedId) {
    return { ok: false, error: "ALLOWED_TELEGRAM_USER_ID is not configured" };
  }

  const search = new URLSearchParams(raw);
  const receivedHash = search.get("hash")?.trim().toLowerCase();
  if (!receivedHash || !/^[0-9a-f]{64}$/.test(receivedHash)) {
    return { ok: false, error: "Invalid hash format" };
  }

  const entries: Array<[string, string]> = [];
  for (const [k, v] of search.entries()) {
    if (k !== "hash") {
      entries.push([k, v]);
    }
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join("\n");

  const expectedHash = await computeTelegramInitDataHash(
    dataCheckString,
    params.botToken.trim(),
  );
  if (!timingSafeEqual(receivedHash, expectedHash)) {
    return { ok: false, error: "Invalid initData signature" };
  }

  const authDateRaw = search.get("auth_date");
  const authDate = Number(authDateRaw);
  if (!Number.isInteger(authDate) || authDate <= 0) {
    return { ok: false, error: "Invalid auth_date" };
  }

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxAgeSeconds = params.maxAgeSeconds ?? 86400; // 24 hours
  if (authDate > nowSeconds + 60) {
    return { ok: false, error: "auth_date is in the future" };
  }
  if (nowSeconds - authDate > maxAgeSeconds) {
    return { ok: false, error: "initData expired" };
  }

  const userRaw = search.get("user");
  if (!userRaw) {
    return { ok: false, error: "Missing user in initData" };
  }

  let user: TelegramWebAppUser;
  try {
    user = JSON.parse(userRaw) as TelegramWebAppUser;
  } catch {
    return { ok: false, error: "Malformed user JSON" };
  }

  if (typeof user?.id !== "number") {
    return { ok: false, error: "Invalid user ID" };
  }

  if (String(user.id) !== allowedId) {
    return { ok: false, error: "Forbidden user" };
  }

  return {
    ok: true,
    data: {
      user,
      authDate,
      queryId: search.get("query_id") ?? undefined,
    },
  };
}
