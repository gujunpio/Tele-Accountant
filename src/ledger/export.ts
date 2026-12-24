import { getOpenBalances } from "../db/ledger";
import { ensureAdminBootstrapped, listActiveUsers } from "../db/users";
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
  ownerUserId: number,
  now: Date = new Date(),
): Promise<CsvExportResult> {
  const res = await db
    .prepare(
      `SELECT e.id, e.entry_date, p.name AS person_name, e.kind, e.amount,
              e.note, e.settlement_id, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.owner_user_id = ?
          AND e.deleted_at IS NULL
        ORDER BY e.entry_date DESC, e.id DESC`,
    )
    .bind(ownerUserId)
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
  const csv = "\uFEFF" + lines.join("\r\n") + "\r\n";

  return {
    csv,
    filename: `so-chi-ho-${today}.csv`,
    rowCount: rows.length,
    openCount,
    closedCount,
  };
}

export async function sendWeeklyBackupForUser(
  env: Env,
  ownerUserId: number,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<{ ok: boolean; rowCount: number; error?: string }> {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) {
    return { ok: false, rowCount: 0, error: "Missing TELEGRAM_BOT_TOKEN" };
  }

  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;

  const [exported, balances] = await Promise.all([
    generateLedgerCsv(env.DB, ownerUserId, now),
    getOpenBalances(env.DB, ownerUserId),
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
  form.append("chat_id", String(ownerUserId));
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

/**
 * Send private weekly CSV backups to every active user in the team.
 */
export async function sendWeeklyBackup(
  env: Env,
  options: { fetchImpl?: typeof fetch; now?: Date } = {},
): Promise<{ ok: boolean; sentCount: number; rowCount: number; error?: string }> {
  const now = options.now ?? new Date();
  await ensureAdminBootstrapped(env.DB, env, now.toISOString());
  const activeUsers = await listActiveUsers(env.DB);
  if (activeUsers.length === 0) {
    return { ok: false, sentCount: 0, rowCount: 0, error: "No active users" };
  }

  let sentCount = 0;
  let totalRows = 0;
  const errors: string[] = [];

  for (const user of activeUsers) {
    const r = await sendWeeklyBackupForUser(env, user.telegram_user_id, options);
    if (r.ok) {
      sentCount++;
      totalRows += r.rowCount;
    } else {
      errors.push(`${user.telegram_user_id}: ${r.error ?? "failed"}`);
    }
  }

  return {
    ok: errors.length === 0,
    sentCount,
    rowCount: totalRows,
    error: errors.length > 0 ? errors.join("; ") : undefined,
  };
}
