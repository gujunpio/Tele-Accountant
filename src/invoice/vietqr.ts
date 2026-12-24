import { InlineKeyboard } from "grammy";
import type { SettlementDetail } from "../db/settlements";
import type { Env } from "../env";
import { normalizeName } from "../ledger/names";
import {
  capitalizeSentence,
  entryNetDelta,
  formatDateShort,
  formatVnd,
} from "../utils/format";
import { escapeHtml } from "../utils/security";

export interface BankConfig {
  bankId: string;
  accountNo: string;
  accountName: string;
  transferOwnerName?: string;
}

const BANK_BINS: Record<string, string> = {
  VCB: "970436",
  VIETCOMBANK: "970436",
  MB: "970422",
  MBBANK: "970422",
  TCB: "970407",
  TECHCOMBANK: "970407",
  ACB: "970416",
  BIDV: "970418",
  ICB: "970415",
  CTG: "970415",
  VIETINBANK: "970415",
  VPB: "970432",
  VPBANK: "970432",
  TPB: "970423",
  TPBANK: "970423",
  STB: "970403",
  SACOMBANK: "970403",
  VIB: "970441",
  SHB: "970443",
  MSB: "970426",
  HDB: "970437",
  HDBANK: "970437",
  OCB: "970448",
  SEAB: "970440",
  VBA: "970405",
  AGR: "970405",
  AGRIBANK: "970405",
  EIB: "970431",
  EXIMBANK: "970431",
  LPB: "970449",
  LPBANK: "970449",
  SCB: "970429",
  TIMO: "963388",
  CAKE: "546034",
  UBANK: "546035",
};

function tlv(tag: string, value: string): string {
  return `${tag}${String(value.length).padStart(2, "0")}${value}`;
}

export function calculateCrc16Ccitt(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) !== 0 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Generate a standard EMVCo VietQR Napas 247 (IBFT) payload string
 * scannable by all Vietnamese banking apps.
 */
export function generateVietQrEmvPayload(params: {
  bankId: string;
  accountNo: string;
  amount: number;
  memo: string;
}): string | null {
  const key = params.bankId.trim().toUpperCase();
  const bin = /^\d{6}$/.test(key) ? key : BANK_BINS[key];
  const accountNo = params.accountNo.trim();
  if (!bin || !accountNo) return null;

  const beneficiary = tlv("00", bin) + tlv("01", accountNo);
  const merchantInfo =
    tlv("00", "A000000727") + tlv("01", beneficiary) + tlv("02", "QRIBFTTA");
  const amt = Math.round(params.amount);

  let payload =
    tlv("00", "01") +
    tlv("01", amt > 0 ? "12" : "11") +
    tlv("38", merchantInfo) +
    tlv("53", "704") +
    (amt > 0 ? tlv("54", String(amt)) : "") +
    tlv("58", "VN");

  const cleanMemo = params.memo
    .replace(/[^A-Za-z0-9\s\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50);
  if (cleanMemo) {
    payload += tlv("62", tlv("08", cleanMemo));
  }

  payload += "6304";
  return payload + calculateCrc16Ccitt(payload);
}

export function getBankConfig(env: Env): BankConfig | null {
  const bankId = env.BANK_ID?.trim() ?? "";
  const accountNo = env.BANK_ACCOUNT_NO?.trim() ?? "";
  const accountName = env.BANK_ACCOUNT_NAME?.trim() ?? "";
  if (!bankId || !accountNo || !accountName) {
    return null;
  }
  return { bankId, accountNo, accountName };
}

export function formatPeriodLabel(month: string | null): string {
  if (!month) return "Tất cả khoản chưa chốt";
  const match = month.match(/^(\d{4})-(\d{2})$/);
  if (!match) return month;
  return `Tháng ${match[2]}/${match[1]}`;
}

function toTitleCaseAscii(input: string): string {
  return normalizeName(input)
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Simple ASCII transfer memo: "<PersonName> - Chuyen khoan cho <AccountHolderFirstName>".
 * Example: "Minh - Chuyen khoan cho Hieu"
 */
export function buildTransferMemo(
  personName: string,
  bank: BankConfig | null,
): string {
  const personAscii = toTitleCaseAscii(personName).slice(0, 20);
  const customOwner = bank?.transferOwnerName
    ? toTitleCaseAscii(bank.transferOwnerName)
    : "";
  const holderWords = bank?.accountName
    ? toTitleCaseAscii(bank.accountName).split(" ").filter(Boolean)
    : [];
  const ownerFirstName =
    customOwner || holderWords[holderWords.length - 1] || "";
  const base = ownerFirstName
    ? `Chuyen khoan cho ${ownerFirstName}`
    : "Chuyen khoan";
  if (!personAscii) return base.slice(0, 50);
  return `${personAscii} - ${base}`.slice(0, 50);
}

/**
 * Natural transfer memo for monthly member renewal (deliberately avoids words like "gia han"/"phi").
 * Format: "<MemberNameAscii> chuyen khoan <OwnerFirstName> <DDMM>"
 * Example: "Nguyen Van A chuyen khoan Hieu 2412"
 */
export function buildRenewalTransferMemo(
  memberDisplayName: string,
  adminBank: BankConfig | null,
  todayVn: string,
): string {
  const memberAscii = toTitleCaseAscii(memberDisplayName).slice(0, 18) || "Ban";
  const customOwner = adminBank?.transferOwnerName
    ? toTitleCaseAscii(adminBank.transferOwnerName)
    : "";
  const holderWords = adminBank?.accountName
    ? toTitleCaseAscii(adminBank.accountName).split(" ").filter(Boolean)
    : [];
  const ownerFirstName =
    customOwner || holderWords[holderWords.length - 1] || "Hieu";
  const m = todayVn.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const ddmm = m ? `${m[3]}${m[2]}` : "";
  const parts = [memberAscii, "chuyen khoan", ownerFirstName, ddmm].filter(
    Boolean,
  );
  return parts.join(" ").slice(0, 50);
}

/**
 * Build VietQR quick-link image URL (compact2 layout, ideal for web/Mini App).
 */
export function buildVietQrUrl(params: {
  bank: BankConfig;
  amount: number;
  memo: string;
}): string {
  const amountInt = Math.round(params.amount);
  const query = new URLSearchParams({
    amount: String(amountInt),
    addInfo: params.memo,
    accountName: params.bank.accountName,
  });
  return `https://img.vietqr.io/image/${encodeURIComponent(params.bank.bankId)}-${encodeURIComponent(params.bank.accountNo)}-compact2.png?${query.toString()}`;
}

/**
 * Build a guaranteed real-PNG QR URL for Telegram sendPhoto (img.vietqr.io serves
 * SVG even for .png paths, which Telegram rejects). Uses the framed VietQR + Napas 247
 * + bank-logo PNG template, falling back to EMVCo QuickChart PNG if needed.
 */
export function buildTelegramQrPhotoUrl(params: {
  bank: BankConfig;
  amount: number;
  memo: string;
}): string {
  const bankKey = params.bank.bankId.trim().toUpperCase();
  const accountNo = params.bank.accountNo.trim();
  if (bankKey && accountNo) {
    const query = new URLSearchParams({
      acc: accountNo,
      bank: bankKey,
      amount: String(Math.round(params.amount)),
      des: params.memo,
      template: "compact",
    });
    return `https://qr.sepay.vn/img?${query.toString()}`;
  }

  const emv = generateVietQrEmvPayload({
    bankId: params.bank.bankId,
    accountNo: params.bank.accountNo,
    amount: params.amount,
    memo: params.memo,
  });
  if (emv) {
    return `https://quickchart.io/qr?size=480&margin=2&text=${encodeURIComponent(emv)}`;
  }
  return buildVietQrUrl(params);
}

export interface RenderedInvoice {
  fullTextHtml: string;
  shortCaptionHtml: string;
  /** img.vietqr.io compact2 URL (for Mini App / web display). */
  qrUrl: string | null;
  /** Guaranteed PNG QR URL for Telegram sendPhoto. */
  telegramQrPhotoUrl: string | null;
  memo: string | null;
  /** True when QR is set and fullTextHtml exceeds Telegram's 1024-char photo caption limit. */
  splitRequired: boolean;
  reply_markup: InlineKeyboard;
}

export function buildInvoiceKeyboard(settlementId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text("✅ Đã thanh toán", `sp:${settlementId}`)
    .text("❌ Huỷ phiếu", `sv:${settlementId}`);
}

export function renderInvoice(
  detail: SettlementDetail,
  bank: BankConfig | null,
  staticQrUrl: string | null = null,
): RenderedInvoice {
  const { settlement, entries, totals } = detail;
  const period = formatPeriodLabel(settlement.month);
  const safePerson = escapeHtml(settlement.person_name);

  const lines: string[] = [
    `🧾 <b>PHIẾU ĐỐI SOÁT #${settlement.id}</b>`,
    `👤 <b>Đối tượng:</b> ${safePerson}`,
    `📅 <b>Kỳ:</b> ${escapeHtml(period)}`,
    "",
    "<b>Chi tiết các khoản:</b>",
  ];

  for (const e of entries) {
    const delta = entryNetDelta(e.kind, e.amount);
    const sign = delta >= 0 ? "+" : "-";
    const kindTag =
      e.kind === "lend"
        ? "chi hộ"
        : e.kind === "borrow"
          ? "mình nợ"
          : e.kind === "payment_in"
            ? "đã trả bạn"
            : "bạn đã trả";
    const noteText = e.note ? capitalizeSentence(e.note) : "";
    const titlePart = noteText
      ? `<b>${escapeHtml(noteText)}</b> <i>(${kindTag})</i>`
      : `<b>${escapeHtml(capitalizeSentence(kindTag))}</b>`;
    lines.push(
      `• <code>${formatDateShort(e.entry_date)}</code> ${titlePart}: <b>${sign}${formatVnd(Math.abs(delta))}</b>`,
    );
  }

  lines.push("");
  if (totals.lend > 0) {
    lines.push(`• Tổng bạn chi hộ: <b>+${formatVnd(totals.lend)}</b>`);
  }
  if (totals.borrow > 0) {
    lines.push(`• Tổng bạn nợ: <b>-${formatVnd(totals.borrow)}</b>`);
  }
  if (totals.paymentIn > 0) {
    lines.push(`• Họ đã trả bớt: <b>-${formatVnd(totals.paymentIn)}</b>`);
  }
  if (totals.paymentOut > 0) {
    lines.push(`• Bạn đã trả bớt: <b>+${formatVnd(totals.paymentOut)}</b>`);
  }

  lines.push("");

  let qrUrl: string | null = null;
  let telegramQrPhotoUrl: string | null = null;
  let memo: string | null = null;

  if (settlement.net > 0) {
    lines.push(
      `💰 <b>Cần thanh toán:</b> ${safePerson} chuyển bạn <b>${formatVnd(settlement.net)}</b>`,
    );
    memo = buildTransferMemo(settlement.person_name, bank);
    if (bank) {
      qrUrl = buildVietQrUrl({ bank, amount: settlement.net, memo });
      telegramQrPhotoUrl = buildTelegramQrPhotoUrl({
        bank,
        amount: settlement.net,
        memo,
      });
      lines.push(
        "",
        `🏦 <b>Ngân hàng:</b> ${escapeHtml(bank.bankId)}`,
        `🔢 <b>STK:</b> <code>${escapeHtml(bank.accountNo)}</code>`,
        `👤 <b>Chủ TK:</b> ${escapeHtml(bank.accountName)}`,
        `📝 <b>Nội dung CK:</b> <code>${escapeHtml(memo)}</code>`,
      );
      if (staticQrUrl) {
        lines.push(
          "",
          `💡 Muốn chuyển số tiền khác? <a href="${escapeHtml(staticQrUrl)}">Tải mã QR tĩnh tại đây</a>`,
        );
      }
    } else {
      lines.push(
        "",
        "<i>(Chưa cấu hình tài khoản ngân hàng nên chưa kèm mã VietQR)</i>",
      );
    }
  } else if (settlement.net < 0) {
    // Never attach user's bank QR when user owes the other person
    lines.push(
      `💸 <b>Kết luận:</b> Bạn cần trả <b>${safePerson}</b> <b>${formatVnd(-settlement.net)}</b>`,
    );
  } else {
    lines.push(
      `⚖️ <b>Kết luận:</b> Đã cân bằng <b>0đ</b> (bấm "Đã thanh toán" để đóng các khoản đối trừ).`,
    );
  }

  const fullTextHtml = lines.join("\n");

  const shortCaptionLines: string[] = [
    `🧾 <b>QR Thanh toán — Phiếu #${settlement.id}</b>`,
    `👤 ${safePerson} chuyển bạn <b>${formatVnd(Math.max(0, settlement.net))}</b>`,
  ];
  if (bank && memo) {
    shortCaptionLines.push(
      `🏦 ${escapeHtml(bank.bankId)} • <code>${escapeHtml(bank.accountNo)}</code> • ${escapeHtml(bank.accountName)}`,
      `📝 Nội dung CK: <code>${escapeHtml(memo)}</code>`,
    );
  }
  if (settlement.net > 0 && staticQrUrl) {
    shortCaptionLines.push(
      `💡 Muốn chuyển số tiền khác? <a href="${escapeHtml(staticQrUrl)}">Tải mã QR tĩnh tại đây</a>`,
    );
  }
  const shortCaptionHtml = shortCaptionLines.join("\n");

  const plainApproxLen = fullTextHtml.replace(/<[^>]+>/g, "").length;
  const splitRequired = Boolean(telegramQrPhotoUrl) && plainApproxLen > 1000;

  return {
    fullTextHtml,
    shortCaptionHtml,
    qrUrl,
    telegramQrPhotoUrl,
    memo,
    splitRequired,
    reply_markup: buildInvoiceKeyboard(settlement.id),
  };
}
