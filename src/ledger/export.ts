import { getOpenBalances } from "../db/ledger";
import type { Env } from "../env";
import type { EntryKind } from "./types";
import { formatDateShort, formatVnd, todayInVietnam } from "../utils/format";

export interface ExportRow {
  id: number;
  entry_date: string;
  person_name: string;
  kind: EntryKind;
  amount: number;
  note: string;
  settlement_id: number | null;
  created_at: string;
}

export interface CsvExportResult {
  /** UTF-8 BOM prefixed CSV string (Excel-safe for Vietnamese). */
  csv: string;
  filename: string;
  rowCount: number;
  openCount: number;
  closedCount: number;
}

const KIND_LABELS: Record<EntryKind, string> = {
  lend: "Chi hộ (họ nợ bạn)",
  borrow: "Bạn nợ họ",
  payment_in: "Họ trả bạn",
  payment_out: "Bạn trả họ",
};

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export async function generateLedgerCsv(
  db: D1Database,
  now: Date = new Date(),
): Promise<CsvExportResult> {
  const res = await db
    .prepare(
      `SELECT e.id, e.entry_date, p.name AS person_name, e.kind, e.amount,
              e.note, e.settlement_id, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.deleted_at IS NULL
        ORDER BY e.entry_date DESC, e.id DESC`,
    )
    .all<ExportRow>();

  const rows = res.results ?? [];
  const headers = [
    "ID",
    "Ngay",
    "Thang",
    "Nguoi",
    "Loai",
    "DienGiai",
    "SoTien",
    "GhiChu",
    "TrangThai",
    "MaPhieu",
    "TaoLuc",
  ];

  let openCount = 0;
  let closedCount = 0;
  const lines: string[] = [headers.join(",")];

  for (const r of rows) {
    const isClosed = r.settlement_id !== null;
    if (isClosed) closedCount++;
    else openCount++;

    const month = r.entry_date.slice(0, 7);
    lines.push(
      [
        r.id,
        r.entry_date,
        month,
        r.person_name,
        r.kind,
        KIND_LABELS[r.kind] ?? r.kind,
        r.amount,
        r.note,
        isClosed ? "da_chot" : "chua_chot",
        r.settlement_id ?? "",
        r.created_at,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }

  const today = todayInVietnam(now);
  // Prefix with UTF-8 BOM (\uFEFF) so Microsoft Excel opens Vietnamese cleanly
  const csv = "\uFEFF" + lines.join("\r\n") + "\r\n";

  return {
    csv,
    filename: `so-chi-ho-${today}.csv`,
    rowCount: rows.length,
    openCount,
    closedCount,
  };
}

export async function sendWeeklyBackup(
  env: Env,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<{ ok: boolean; rowCount: number; error?: string }> {
  const chatId = env.ALLOWED_TELEGRAM_USER_ID?.trim();
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!chatId || !botToken) {
    return {
      ok: false,
      rowCount: 0,
      error: "Missing ALLOWED_TELEGRAM_USER_ID or TELEGRAM_BOT_TOKEN",
    };
  }

  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;

  const [exported, balances] = await Promise.all([
    generateLedgerCsv(env.DB, now),
    getOpenBalances(env.DB),
  ]);

  let totalReceivable = 0;
  let totalPayable = 0;
  for (const b of balances) {
    if (b.net > 0) totalReceivable += b.net;
    if (b.net < 0) totalPayable += -b.net;
  }

  const todayStr = formatDateShort(todayInVietnam(now), now);
  const caption = [
    `📦 <b>Sao lưu sổ định kỳ hàng tuần (${todayStr})</b>`,
    `• Tổng giao dịch: <b>${exported.rowCount}</b> (${exported.openCount} đang mở, ${exported.closedCount} đã chốt)`,
    `• Họ nợ bạn: <b>${formatVnd(totalReceivable)}</b> | Bạn nợ họ: <b>${formatVnd(totalPayable)}</b>`,
  ].join("\n");

  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(
    "document",
    new Blob([exported.csv], { type: "text/csv;charset=utf-8" }),
    exported.filename,
  );
  form.append("caption", caption);
  form.append("parse_mode", "HTML");

  const res = await fetchImpl(
    `https://api.telegram.org/bot${botToken}/sendDocument`,
    { method: "POST", body: form },
  );
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
  };
  if (!res.ok || !json.ok) {
    return {
      ok: false,
      rowCount: exported.rowCount,
      error: json.description ?? `Telegram HTTP ${res.status}`,
    };
  }

  return { ok: true, rowCount: exported.rowCount };
}
