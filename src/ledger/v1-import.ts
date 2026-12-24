import { getOrCreatePerson } from "../db/ledger";
import { normalizeName } from "./names";
import type { EntryKind } from "./types";
import { entryNetDelta, parseAmountInput } from "../utils/format";

export interface V1ParsedRow {
  rowNumber: number;
  externalId: string;
  entryDate: string;
  month: string;
  personName: string;
  personNorm: string;
  kind: EntryKind;
  amount: number;
  note: string;
  isClosed: boolean;
  createdAt: string;
}

export interface V1SkippedRow {
  rowNumber: number;
  reason: string;
}

export interface V1PersonSummary {
  personNorm: string;
  personName: string;
  openLend: number;
  openBorrow: number;
  openPaymentIn: number;
  openPaymentOut: number;
  openNet: number;
  openCount: number;
  closedCount: number;
}

export interface V1ParseResult {
  rows: V1ParsedRow[];
  skipped: V1SkippedRow[];
  summaryByPerson: V1PersonSummary[];
  openCount: number;
  closedCount: number;
}

/**
 * RFC 4180 CSV parser with UTF-8 BOM stripping and quoted-field support.
 */
export function parseCsv(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

function normalizeHeaderKey(h: string): string {
  return normalizeName(h).replace(/\s+/g, "");
}

function parseV1Date(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  // YYYY-MM-DD (or ISO timestamp)
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2]!.padStart(2, "0")}-${iso[3]!.padStart(2, "0")}`;
  }

  // DD/MM/YYYY
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    // Assume DD/MM/YYYY unless second number > 12 (MM/DD/YYYY from Sheets)
    const day = b > 12 ? b : a;
    const month = b > 12 ? a : b;
    return `${dmy[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  return null;
}

function mapV1Kind(raw: string): EntryKind | null {
  const norm = normalizeName(raw).replace(/\s+/g, "_");
  switch (norm) {
    case "chi_ho":
    case "chiho":
    case "lend":
      return "lend";
    case "no":
    case "borrow":
      return "borrow";
    case "payment_in":
    case "ho_tra":
      return "payment_in";
    case "payment_out":
    case "minh_tra":
      return "payment_out";
    default:
      return null;
  }
}

function isV1Closed(rawStatus: string): boolean {
  const norm = normalizeName(rawStatus).replace(/\s+/g, "_");
  return norm === "da_chot" || norm === "dachot" || norm === "paid" || norm === "closed";
}

function parseV1Amount(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseAmountInput(trimmed);
  if (direct) return direct;
  const numeric = Number(trimmed.replace(/[^\d.-]/g, ""));
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.round(numeric);
  }
  return null;
}

/**
 * Parse a CSV exported from v1 Google Sheet tab `GiaoDich`.
 * Maps: chi_ho -> lend, no -> borrow, da_chot -> closed.
 */
export function parseV1GiaoDichCsv(csvText: string): V1ParseResult {
  const grid = parseCsv(csvText);
  if (grid.length < 2) {
    return {
      rows: [],
      skipped: [],
      summaryByPerson: [],
      openCount: 0,
      closedCount: 0,
    };
  }

  const headerRow = grid[0]!;
  const colIndex = new Map<string, number>();
  headerRow.forEach((h, idx) => colIndex.set(normalizeHeaderKey(h), idx));

  const getCol = (r: string[], ...keys: string[]): string => {
    for (const k of keys) {
      const idx = colIndex.get(k);
      if (idx !== undefined && r[idx] !== undefined) {
        return r[idx]!.trim();
      }
    }
    return "";
  };

  const rows: V1ParsedRow[] = [];
  const skipped: V1SkippedRow[] = [];
  const summaryMap = new Map<string, V1PersonSummary>();
  let openCount = 0;
  let closedCount = 0;

  for (let i = 1; i < grid.length; i++) {
    const r = grid[i]!;
    const rowNumber = i + 1;

    const rawPerson = getCol(r, "nguoi", "person", "ten");
    const personNorm = normalizeName(rawPerson);
    if (!personNorm) {
      skipped.push({ rowNumber, reason: "Thiếu tên người (Nguoi)" });
      continue;
    }

    const rawKind = getCol(r, "loai", "kind");
    const kind = mapV1Kind(rawKind);
    if (!kind) {
      skipped.push({
        rowNumber,
        reason: `Loại giao dịch không hợp lệ: "${rawKind}"`,
      });
      continue;
    }

    const rawAmount = getCol(r, "sotien", "amount");
    const amount = parseV1Amount(rawAmount);
    if (!amount || amount <= 0) {
      skipped.push({
        rowNumber,
        reason: `Số tiền không hợp lệ: "${rawAmount}"`,
      });
      continue;
    }

    const rawDate = getCol(r, "ngay", "date", "entrydate");
    const entryDate = parseV1Date(rawDate) ?? "1970-01-01";
    const month = entryDate.slice(0, 7);
    const note = getCol(r, "noidung", "ghichu", "note");
    const rawStatus = getCol(r, "trangthai", "status");
    const closed = isV1Closed(rawStatus);
    const rawId = getCol(r, "id");
    const rawCreated = getCol(r, "taoluc", "createdat");
    const createdAt = rawCreated || `${entryDate}T00:00:00.000Z`;

    const externalId = rawId
      ? `v1:${rawId}`
      : `v1:row:${rowNumber}:${entryDate}:${personNorm}:${kind}:${amount}`;

    rows.push({
      rowNumber,
      externalId,
      entryDate,
      month,
      personName: rawPerson.trim().replace(/\s+/g, " "),
      personNorm,
      kind,
      amount,
      note,
      isClosed: closed,
      createdAt,
    });

    if (closed) closedCount++;
    else openCount++;

    let sum = summaryMap.get(personNorm);
    if (!sum) {
      sum = {
        personNorm,
        personName: rawPerson.trim().replace(/\s+/g, " "),
        openLend: 0,
        openBorrow: 0,
        openPaymentIn: 0,
        openPaymentOut: 0,
        openNet: 0,
        openCount: 0,
        closedCount: 0,
      };
      summaryMap.set(personNorm, sum);
    }

    if (closed) {
      sum.closedCount++;
    } else {
      sum.openCount++;
      if (kind === "lend") sum.openLend += amount;
      else if (kind === "borrow") sum.openBorrow += amount;
      else if (kind === "payment_in") sum.openPaymentIn += amount;
      else if (kind === "payment_out") sum.openPaymentOut += amount;
      sum.openNet += entryNetDelta(kind, amount);
    }
  }

  const summaryByPerson = Array.from(summaryMap.values()).sort(
    (a, b) => Math.abs(b.openNet) - Math.abs(a.openNet) || a.personName.localeCompare(b.personName),
  );

  return {
    rows,
    skipped,
    summaryByPerson,
    openCount,
    closedCount,
  };
}

export interface V1ImportReport {
  totalParsed: number;
  insertedCount: number;
  skippedExistingCount: number;
  openInserted: number;
  closedInserted: number;
}

/**
 * Idempotently import parsed v1 rows directly into D1.
 * Running twice with the same rows inserts 0 additional entries.
 */
export async function importV1RowsIntoD1(
  db: D1Database,
  ownerUserId: number,
  rows: V1ParsedRow[],
  nowIso: string = new Date().toISOString(),
): Promise<V1ImportReport> {
  let insertedCount = 0;
  let skippedExistingCount = 0;
  let openInserted = 0;
  let closedInserted = 0;

  const legacySettlementByPerson = new Map<number, number>();

  async function getOrCreateLegacyPaidSettlement(
    personId: number,
  ): Promise<number> {
    const cached = legacySettlementByPerson.get(personId);
    if (cached !== undefined) return cached;

    const existing = await db
      .prepare(
        `SELECT id FROM settlements
          WHERE owner_user_id = ? AND person_id = ? AND month = 'v1-import' AND status = 'paid'
          LIMIT 1`,
      )
      .bind(ownerUserId, personId)
      .first<{ id: number }>();
    if (existing?.id) {
      legacySettlementByPerson.set(personId, Number(existing.id));
      return Number(existing.id);
    }

    const res = await db
      .prepare(
        `INSERT INTO settlements (owner_user_id, person_id, month, net, status, created_at, paid_at)
         VALUES (?, ?, 'v1-import', 0, 'paid', ?, ?)`,
      )
      .bind(ownerUserId, personId, nowIso, nowIso)
      .run();
    const id = Number(res.meta?.last_row_id ?? 0);
    legacySettlementByPerson.set(personId, id);
    return id;
  }

  for (const row of rows) {
    const { person } = await getOrCreatePerson(db, ownerUserId, row.personName);
    const settlementId = row.isClosed
      ? await getOrCreateLegacyPaidSettlement(person.id)
      : null;

    const insertRes = await db
      .prepare(
        `INSERT OR IGNORE INTO entries
          (owner_user_id, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id,
           settlement_id, deleted_at, created_at, external_id)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
      )
      .bind(
        ownerUserId,
        person.id,
        row.kind,
        row.amount,
        row.note,
        row.entryDate,
        settlementId,
        row.createdAt,
        row.externalId,
      )
      .run();

    const changes = Number(insertRes.meta?.changes ?? 0);
    if (changes > 0) {
      insertedCount++;
      if (row.isClosed) {
        closedInserted++;
        const entryId = Number(insertRes.meta?.last_row_id ?? 0);
        if (entryId && settlementId) {
          await db
            .prepare(
              "INSERT OR IGNORE INTO settlement_entries (settlement_id, entry_id) VALUES (?, ?)",
            )
            .bind(settlementId, entryId)
            .run();
        }
      } else {
        openInserted++;
      }
    } else {
      skippedExistingCount++;
    }
  }

  return {
    totalParsed: rows.length,
    insertedCount,
    skippedExistingCount,
    openInserted,
    closedInserted,
  };
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Generate a 100% idempotent SQL script for executing via `wrangler d1 execute --file=...`.
 * Running this SQL script twice against D1 adds nothing on the second run.
 */
export function buildIdempotentImportSql(
  rows: V1ParsedRow[],
  ownerUserId = 0,
  nowIso: string = new Date().toISOString(),
): string {
  const statements: string[] = [];
  const owner = Math.trunc(ownerUserId);

  const uniquePeople = new Map<string, string>();
  const closedPeople = new Set<string>();
  for (const r of rows) {
    if (!uniquePeople.has(r.personNorm)) {
      uniquePeople.set(r.personNorm, r.personName);
    }
    if (r.isClosed) {
      closedPeople.add(r.personNorm);
    }
  }

  for (const [norm, name] of uniquePeople.entries()) {
    statements.push(
      `INSERT OR IGNORE INTO people (owner_user_id, name, name_norm) VALUES (${owner}, ${sqlString(name)}, ${sqlString(norm)});`,
    );
  }

  for (const norm of closedPeople) {
    statements.push(
      `INSERT INTO settlements (owner_user_id, person_id, month, net, status, created_at, paid_at) ` +
        `SELECT ${owner}, p.id, 'v1-import', 0, 'paid', ${sqlString(nowIso)}, ${sqlString(nowIso)} ` +
        `FROM people p WHERE p.owner_user_id = ${owner} AND p.name_norm = ${sqlString(norm)} ` +
        `AND NOT EXISTS (SELECT 1 FROM settlements s WHERE s.owner_user_id = ${owner} AND s.person_id = p.id AND s.month = 'v1-import' AND s.status = 'paid');`,
    );
  }

  for (const r of rows) {
    const settlementExpr = r.isClosed
      ? `(SELECT s.id FROM settlements s JOIN people p2 ON p2.id = s.person_id WHERE s.owner_user_id = ${owner} AND p2.name_norm = ${sqlString(r.personNorm)} AND s.month = 'v1-import' AND s.status = 'paid' LIMIT 1)`
      : "NULL";

    statements.push(
      `INSERT OR IGNORE INTO entries (owner_user_id, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id, settlement_id, deleted_at, created_at, external_id) ` +
        `SELECT ${owner}, p.id, ${sqlString(r.kind)}, ${Math.round(r.amount)}, ${sqlString(r.note)}, ${sqlString(r.entryDate)}, NULL, NULL, ${settlementExpr}, NULL, ${sqlString(r.createdAt)}, ${sqlString(r.externalId)} ` +
        `FROM people p WHERE p.owner_user_id = ${owner} AND p.name_norm = ${sqlString(r.personNorm)};`,
    );

    if (r.isClosed) {
      statements.push(
        `INSERT OR IGNORE INTO settlement_entries (settlement_id, entry_id) ` +
          `SELECT e.settlement_id, e.id FROM entries e WHERE e.owner_user_id = ${owner} AND e.external_id = ${sqlString(r.externalId)} AND e.settlement_id IS NOT NULL;`,
      );
    }
  }

  return statements.join("\n") + "\n";
}
