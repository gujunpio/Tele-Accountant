import type { EntryKind } from "../ledger/types";
import { escapeHtml } from "./security";

const VN_TZ_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Return current YYYY-MM-DD date in Asia/Ho_Chi_Minh (UTC+7).
 */
export function todayInVietnam(now: Date = new Date()): string {
  const vnTime = new Date(now.getTime() + VN_TZ_OFFSET_MS);
  const year = vnTime.getUTCFullYear();
  const month = String(vnTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(vnTime.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Capitalize the first character of a Vietnamese sentence/note cleanly.
 */
export function capitalizeSentence(input: string): string {
  const s = input.trim();
  if (!s) return "";
  return s.charAt(0).toLocaleUpperCase("vi-VN") + s.slice(1);
}

/**
 * Format integer VND with dot thousands separator and "đ" suffix (e.g. 75.000đ).
 */
export function formatVnd(amount: number): string {
  const rounded = Math.round(Math.abs(amount));
  const formatted = String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${formatted}đ`;
}

/**
 * Format YYYY-MM-DD as DD/MM (or DD/MM/YYYY if year differs from current VN year).
 */
export function formatDateShort(yyyyMmDd: string, now: Date = new Date()): string {
  const match = yyyyMmDd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return yyyyMmDd;
  const [, year, month, day] = match;
  const currentYear = todayInVietnam(now).slice(0, 4);
  return year === currentYear ? `${day}/${month}` : `${day}/${month}/${year}`;
}

/**
 * Flip the direction of an entry: lend <-> borrow, payment_in <-> payment_out.
 */
export function flipKind(kind: EntryKind): EntryKind {
  switch (kind) {
    case "lend":
      return "borrow";
    case "borrow":
      return "lend";
    case "payment_in":
      return "payment_out";
    case "payment_out":
      return "payment_in";
  }
}

/**
 * Plain Vietnamese HTML-escaped wording for a single entry.
 * Example: "<b>Nam</b> nợ bạn <b>75.000đ</b>"
 */
export function formatEntryStatementHtml(
  name: string,
  kind: EntryKind,
  amount: number,
  isNewPerson = false,
): string {
  const safeName = escapeHtml(name) + (isNewPerson ? " <i>(mới)</i>" : "");
  const money = `<b>${formatVnd(amount)}</b>`;
  switch (kind) {
    case "lend":
      return `<b>${safeName}</b> nợ bạn ${money}`;
    case "borrow":
      return `Bạn nợ <b>${safeName}</b> ${money}`;
    case "payment_in":
      return `<b>${safeName}</b> đã trả bạn ${money}`;
    case "payment_out":
      return `Bạn đã trả <b>${safeName}</b> ${money}`;
  }
}

/**
 * Plain Vietnamese HTML-escaped wording for a person's net balance.
 * Positive net => they owe me. Negative net => I owe them.
 */
export function formatBalanceHtml(name: string, net: number): string {
  const safeName = escapeHtml(name);
  if (net > 0) {
    return `<b>${safeName}</b> nợ bạn <b>${formatVnd(net)}</b>`;
  }
  if (net < 0) {
    return `Bạn nợ <b>${safeName}</b> <b>${formatVnd(-net)}</b>`;
  }
  return `<b>${safeName}</b>: đã cân bằng (0đ)`;
}

/**
 * Compute net balance delta for a single entry kind and positive amount.
 * net = lend - borrow - payment_in + payment_out
 */
export function entryNetDelta(kind: EntryKind, amount: number): number {
  switch (kind) {
    case "lend":
      return amount;
    case "borrow":
      return -amount;
    case "payment_in":
      return -amount;
    case "payment_out":
      return amount;
  }
}

/**
 * Parse Vietnamese shorthand money strings (e.g., "150k", "1tr2", "1.5tr", "75.000", "50000").
 * Returns positive integer VND or null if invalid.
 */
export function parseAmountInput(raw: string): number | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/đ|vnd|vnđ|d$/gi, "")
    .replace(/\s+/g, "");
  if (!cleaned) return null;

  // "1tr2" or "1tr25" or "1.2tr" or "1,5tr" or "2trieu"
  const trCompact = cleaned.match(/^(\d+)(?:tr|triệu|trieu)(\d+)?$/);
  if (trCompact) {
    const whole = Number(trCompact[1]);
    const fracStr = trCompact[2] ?? "";
    const frac = fracStr ? Number(fracStr) * Math.pow(10, 6 - fracStr.length) : 0;
    const total = Math.round(whole * 1_000_000 + frac);
    return total > 0 ? total : null;
  }

  const trDec = cleaned.match(/^(\d+[.,]\d+)(?:tr|triệu|trieu)$/);
  if (trDec) {
    const val = Number(trDec[1]!.replace(",", "."));
    const total = Math.round(val * 1_000_000);
    return Number.isFinite(total) && total > 0 ? total : null;
  }

  // "150k", "15.5k", "90nghìn"
  const kMatch = cleaned.match(/^(\d+(?:[.,]\d+)?)(?:k|nghin|nghìn|ngan|ngàn)$/);
  if (kMatch) {
    const val = Number(kMatch[1]!.replace(",", "."));
    const total = Math.round(val * 1_000);
    return Number.isFinite(total) && total > 0 ? total : null;
  }

  // Plain integer with optional dot/comma thousand separators: "150.000" or "150,000" or "150000"
  if (/^\d{1,3}([.,]\d{3})+$/.test(cleaned) || /^\d+$/.test(cleaned)) {
    const digits = cleaned.replace(/[.,]/g, "");
    const total = Number(digits);
    return Number.isSafeInteger(total) && total > 0 ? total : null;
  }

  return null;
}
