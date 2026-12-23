const encoder = new TextEncoder();

/**
 * Constant-time string comparison for secrets and tokens.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Verify X-Telegram-Bot-Api-Secret-Token header against configured secret.
 */
export function verifyWebhookSecret(
  headerValue: string | null | undefined,
  expectedSecret: string | undefined,
): boolean {
  if (!headerValue || !expectedSecret) {
    return false;
  }
  return timingSafeEqual(headerValue, expectedSecret);
}

/**
 * Escape user-provided text for Telegram HTML parse_mode.
 */
export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
