import type { EntryKind, EntryRow } from "../ledger/types";
import { entryNetDelta } from "../utils/format";

export type SettlementStatus = "issued" | "paid" | "void";

export interface SettlementRow {
  id: number;
  person_id: number;
  person_name: string;
  month: string | null;
  net: number;
  status: SettlementStatus;
  created_at: string;
  paid_at: string | null;
}

export interface SettlementTotals {
  lend: number;
  borrow: number;
  paymentIn: number;
  paymentOut: number;
  net: number;
}

export interface SettlementDetail {
  settlement: SettlementRow;
  entries: EntryRow[];
  totals: SettlementTotals;
}

export function computeTotals(entries: Array<{ kind: EntryKind; amount: number }>): SettlementTotals {
  let lend = 0;
  let borrow = 0;
  let paymentIn = 0;
  let paymentOut = 0;

  for (const e of entries) {
    switch (e.kind) {
      case "lend":
        lend += e.amount;
        break;
      case "borrow":
        borrow += e.amount;
        break;
      case "payment_in":
        paymentIn += e.amount;
        break;
      case "payment_out":
        paymentOut += e.amount;
        break;
    }
  }

  return {
    lend,
    borrow,
    paymentIn,
    paymentOut,
    net: lend - borrow - paymentIn + paymentOut,
  };
}

export async function getOpenMonthsForPerson(
  db: D1Database,
  personId: number,
): Promise<Array<{ month: string; count: number; net: number }>> {
  const res = await db
    .prepare(
      `SELECT substr(entry_date, 1, 7) AS month,
              COUNT(id) AS count,
              COALESCE(SUM(CASE
                WHEN kind = 'lend' THEN amount
                WHEN kind = 'borrow' THEN -amount
                WHEN kind = 'payment_in' THEN -amount
                WHEN kind = 'payment_out' THEN amount
                ELSE 0 END), 0) AS net
         FROM entries
        WHERE person_id = ?
          AND settlement_id IS NULL
          AND deleted_at IS NULL
        GROUP BY substr(entry_date, 1, 7)
        ORDER BY month DESC`,
    )
    .bind(personId)
    .all<{ month: string; count: number; net: number }>();

  return (res.results ?? []).map((r) => ({
    month: String(r.month),
    count: Number(r.count),
    net: Number(r.net),
  }));
}

export async function getOpenEntriesForPerson(
  db: D1Database,
  personId: number,
  month: string | null = null,
): Promise<EntryRow[]> {
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    const res = await db
      .prepare(
        `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
                e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
                e.deleted_at, e.created_at
           FROM entries e
           JOIN people p ON p.id = e.person_id
          WHERE e.person_id = ?
            AND e.settlement_id IS NULL
            AND e.deleted_at IS NULL
            AND substr(e.entry_date, 1, 7) = ?
          ORDER BY e.entry_date ASC, e.id ASC`,
      )
      .bind(personId, month)
      .all<EntryRow>();
    return res.results ?? [];
  }

  const res = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.person_id = ?
          AND e.settlement_id IS NULL
          AND e.deleted_at IS NULL
        ORDER BY e.entry_date ASC, e.id ASC`,
    )
    .bind(personId)
    .all<EntryRow>();
  return res.results ?? [];
}

/**
 * Create a new 'issued' settlement snapshotting the exact open entry IDs at this moment.
 * Does NOT close the entries yet; marking paid will close ONLY these snapshotted entries.
 */
export async function issueSettlement(
  db: D1Database,
  personId: number,
  month: string | null = null,
  nowIso: string = new Date().toISOString(),
): Promise<SettlementDetail | null> {
  const normalizedMonth =
    month && /^\d{4}-\d{2}$/.test(month) ? month : null;
  const openEntries = await getOpenEntriesForPerson(
    db,
    personId,
    normalizedMonth,
  );
  if (openEntries.length === 0) {
    return null;
  }

  const totals = computeTotals(openEntries);
  const insertRes = await db
    .prepare(
      `INSERT INTO settlements (person_id, month, net, status, created_at, paid_at)
       VALUES (?, ?, ?, 'issued', ?, NULL)`,
    )
    .bind(personId, normalizedMonth, totals.net, nowIso)
    .run();

  const settlementId = Number(insertRes.meta?.last_row_id ?? 0);
  if (!settlementId) {
    throw new Error("Failed to insert settlement record.");
  }

  const snapshotStmts = openEntries.map((entry) =>
    db
      .prepare(
        "INSERT INTO settlement_entries (settlement_id, entry_id) VALUES (?, ?)",
      )
      .bind(settlementId, entry.id),
  );
  await db.batch(snapshotStmts);

  const personName = openEntries[0]!.person_name;
  return {
    settlement: {
      id: settlementId,
      person_id: personId,
      person_name: personName,
      month: normalizedMonth,
      net: totals.net,
      status: "issued",
      created_at: nowIso,
      paid_at: null,
    },
    entries: openEntries,
    totals,
  };
}

export async function getSettlementDetail(
  db: D1Database,
  settlementId: number,
): Promise<SettlementDetail | null> {
  const settlement = await db
    .prepare(
      `SELECT s.id, s.person_id, p.name AS person_name, s.month, s.net,
              s.status, s.created_at, s.paid_at
         FROM settlements s
         JOIN people p ON p.id = s.person_id
        WHERE s.id = ?`,
    )
    .bind(settlementId)
    .first<SettlementRow>();

  if (!settlement) return null;

  const entriesRes = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM settlement_entries se
         JOIN entries e ON e.id = se.entry_id
         JOIN people p ON p.id = e.person_id
        WHERE se.settlement_id = ?
        ORDER BY e.entry_date ASC, e.id ASC`,
    )
    .bind(settlementId)
    .all<EntryRow>();

  const entries = entriesRes.results ?? [];
  return {
    settlement: {
      ...settlement,
      net: Number(settlement.net),
    },
    entries,
    totals: computeTotals(entries),
  };
}

export type MarkPaidResult =
  | { status: "paid"; detail: SettlementDetail }
  | { status: "already_paid"; detail: SettlementDetail }
  | { status: "already_void"; detail: SettlementDetail }
  | { status: "voided_stale"; detail: SettlementDetail; reason: string }
  | { status: "not_found" };

/**
 * Mark an issued settlement as paid:
 * - Verifies every snapshotted entry is still open, undeleted, belongs to the same person,
 *   and sums to the exact issued net.
 * - If any entry was modified, deleted, or settled elsewhere, automatically voids the
 *   settlement and asks the user to reissue.
 * - Otherwise closes ONLY the snapshotted entries in one batch, leaving any newer entries open.
 */
export async function markSettlementPaid(
  db: D1Database,
  settlementId: number,
  nowIso: string = new Date().toISOString(),
): Promise<MarkPaidResult> {
  const detail = await getSettlementDetail(db, settlementId);
  if (!detail) return { status: "not_found" };

  if (detail.settlement.status === "paid") {
    return { status: "already_paid", detail };
  }
  if (detail.settlement.status === "void") {
    return { status: "already_void", detail };
  }

  // Integrity check on snapshotted entries
  let staleReason: string | null = null;
  if (detail.entries.length === 0) {
    staleReason = "Phiếu không còn khoản giao dịch nào.";
  } else {
    let currentNet = 0;
    for (const e of detail.entries) {
      if (e.deleted_at !== null) {
        staleReason = "Có giao dịch trong phiếu đã bị xoá sau khi xuất phiếu.";
        break;
      }
      if (e.settlement_id !== null) {
        staleReason = "Có giao dịch trong phiếu đã được chốt ở phiếu khác.";
        break;
      }
      if (e.person_id !== detail.settlement.person_id) {
        staleReason = "Có giao dịch trong phiếu đã bị đổi sang người khác.";
        break;
      }
      currentNet += entryNetDelta(e.kind, e.amount);
    }

    if (!staleReason && currentNet !== detail.settlement.net) {
      staleReason =
        "Số tiền hoặc chiều giao dịch trong phiếu đã thay đổi sau khi xuất phiếu.";
    }
  }

  if (staleReason) {
    await db
      .prepare("UPDATE settlements SET status = 'void' WHERE id = ? AND status = 'issued'")
      .bind(settlementId)
      .run();
    const voidedDetail = (await getSettlementDetail(db, settlementId)) ?? {
      ...detail,
      settlement: { ...detail.settlement, status: "void" as const },
    };
    return { status: "voided_stale", detail: voidedDetail, reason: staleReason };
  }

  // Close ONLY the snapshotted entries in one atomic batch
  const stmts = [
    ...detail.entries.map((entry) =>
      db
        .prepare(
          "UPDATE entries SET settlement_id = ? WHERE id = ? AND settlement_id IS NULL AND deleted_at IS NULL",
        )
        .bind(settlementId, entry.id),
    ),
    db
      .prepare(
        "UPDATE settlements SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'issued'",
      )
      .bind(nowIso, settlementId),
  ];

  const results = await db.batch(stmts);
  // Verify every snapshotted entry was actually updated (guards against concurrent races)
  const expectedUpdates = detail.entries.length;
  for (let i = 0; i < expectedUpdates; i++) {
    if ((results[i]?.meta?.changes ?? 0) !== 1) {
      // Revert any partial updates and void the stale settlement
      await db.batch([
        db
          .prepare("UPDATE entries SET settlement_id = NULL WHERE settlement_id = ?")
          .bind(settlementId),
        db
          .prepare("UPDATE settlements SET status = 'void', paid_at = NULL WHERE id = ?")
          .bind(settlementId),
      ]);
      const voidedDetail = (await getSettlementDetail(db, settlementId)) ?? {
        ...detail,
        settlement: { ...detail.settlement, status: "void" as const },
      };
      return {
        status: "voided_stale",
        detail: voidedDetail,
        reason: "Giao dịch vừa thay đổi đồng thời. Vui lòng tạo lại phiếu mới.",
      };
    }
  }

  const paidDetail = (await getSettlementDetail(db, settlementId)) ?? {
    ...detail,
    settlement: { ...detail.settlement, status: "paid" as const, paid_at: nowIso },
  };
  return { status: "paid", detail: paidDetail };
}

export async function voidSettlement(
  db: D1Database,
  settlementId: number,
): Promise<{ ok: boolean; detail: SettlementDetail | null }> {
  const detail = await getSettlementDetail(db, settlementId);
  if (!detail) return { ok: false, detail: null };
  if (detail.settlement.status !== "issued") {
    return { ok: false, detail };
  }

  await db
    .prepare("UPDATE settlements SET status = 'void' WHERE id = ? AND status = 'issued'")
    .bind(settlementId)
    .run();

  const updated = await getSettlementDetail(db, settlementId);
  return { ok: true, detail: updated };
}
