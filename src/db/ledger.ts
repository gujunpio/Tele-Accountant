import type {
  Alias,
  DraftPayload,
  EntryKind,
  EntryRow,
  Person,
  PersonBalance,
  ResolvedEntryInput,
} from "../ledger/types";
import { normalizeName } from "../ledger/names";
import { flipKind } from "../utils/format";

export interface PersonWithCounts extends Person {
  active_count: number;
  open_count: number;
}

export async function listPeople(
  db: D1Database,
  ownerUserId: number,
): Promise<Person[]> {
  const res = await db
    .prepare(
      "SELECT id, name, name_norm FROM people WHERE owner_user_id = ? ORDER BY name ASC",
    )
    .bind(ownerUserId)
    .all<Person>();
  return res.results ?? [];
}

export async function listPeopleWithCounts(
  db: D1Database,
  ownerUserId: number,
): Promise<PersonWithCounts[]> {
  const res = await db
    .prepare(
      `SELECT p.id, p.name, p.name_norm,
              COUNT(CASE WHEN e.deleted_at IS NULL THEN 1 END) AS active_count,
              COUNT(CASE WHEN e.deleted_at IS NULL AND e.settlement_id IS NULL THEN 1 END) AS open_count
         FROM people p
         LEFT JOIN entries e ON e.person_id = p.id AND e.owner_user_id = p.owner_user_id
        WHERE p.owner_user_id = ?
        GROUP BY p.id, p.name, p.name_norm
        ORDER BY p.name ASC`,
    )
    .bind(ownerUserId)
    .all<PersonWithCounts>();
  return (res.results ?? []).map((r) => ({
    ...r,
    active_count: Number(r.active_count ?? 0),
    open_count: Number(r.open_count ?? 0),
  }));
}

export async function renamePerson(
  db: D1Database,
  ownerUserId: number,
  personId: number,
  newDisplayName: string,
): Promise<{ ok: true; person: Person } | { ok: false; error: string }> {
  const cleanName = newDisplayName.trim().replace(/\s+/g, " ");
  const norm = normalizeName(cleanName);
  if (!norm) {
    return { ok: false, error: "Tên người không được để trống." };
  }

  const existing = await getPersonById(db, ownerUserId, personId);
  if (!existing) {
    return { ok: false, error: "Không tìm thấy người này." };
  }

  const conflict = await db
    .prepare(
      "SELECT id, name FROM people WHERE owner_user_id = ? AND name_norm = ? AND id != ?",
    )
    .bind(ownerUserId, norm, personId)
    .first<{ id: number; name: string }>();
  if (conflict) {
    return {
      ok: false,
      error: `Tên "${conflict.name}" đã tồn tại. Hãy dùng nút Gộp để gộp thành 1 người.`,
    };
  }

  await db
    .prepare(
      "UPDATE people SET name = ?, name_norm = ? WHERE id = ? AND owner_user_id = ?",
    )
    .bind(cleanName, norm, personId, ownerUserId)
    .run();

  return {
    ok: true,
    person: { id: personId, name: cleanName, name_norm: norm },
  };
}

export async function mergePerson(
  db: D1Database,
  ownerUserId: number,
  sourcePersonId: number,
  targetPersonId: number,
  rememberAlias = false,
): Promise<{ ok: true; target: Person } | { ok: false; error: string }> {
  if (sourcePersonId === targetPersonId) {
    return { ok: false, error: "Không thể gộp một người vào chính họ." };
  }

  const [source, target] = await Promise.all([
    getPersonById(db, ownerUserId, sourcePersonId),
    getPersonById(db, ownerUserId, targetPersonId),
  ]);
  if (!source || !target) {
    return { ok: false, error: "Không tìm thấy người nguồn hoặc người đích." };
  }

  const stmts = [
    db
      .prepare(
        "UPDATE entries SET person_id = ? WHERE person_id = ? AND owner_user_id = ?",
      )
      .bind(target.id, source.id, ownerUserId),
    db
      .prepare(
        "UPDATE settlements SET person_id = ? WHERE person_id = ? AND owner_user_id = ?",
      )
      .bind(target.id, source.id, ownerUserId),
    db
      .prepare(
        "UPDATE OR IGNORE aliases SET person_id = ? WHERE person_id = ? AND owner_user_id = ?",
      )
      .bind(target.id, source.id, ownerUserId),
    db
      .prepare("DELETE FROM aliases WHERE person_id = ? AND owner_user_id = ?")
      .bind(source.id, ownerUserId),
  ];

  if (
    rememberAlias &&
    source.name_norm &&
    source.name_norm !== target.name_norm
  ) {
    stmts.push(
      db
        .prepare(
          "INSERT OR REPLACE INTO aliases (owner_user_id, alias_norm, person_id) VALUES (?, ?, ?)",
        )
        .bind(ownerUserId, source.name_norm, target.id),
    );
  }

  stmts.push(
    db
      .prepare("DELETE FROM people WHERE id = ? AND owner_user_id = ?")
      .bind(source.id, ownerUserId),
  );

  await db.batch(stmts);
  return { ok: true, target };
}

export async function deletePersonIfUnused(
  db: D1Database,
  ownerUserId: number,
  personId: number,
): Promise<{ ok: true } | { ok: false; activeCount: number; error: string }> {
  const existing = await getPersonById(db, ownerUserId, personId);
  if (!existing) {
    return { ok: false, activeCount: 0, error: "Không tìm thấy người này." };
  }

  const row = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM entries WHERE person_id = ? AND owner_user_id = ? AND deleted_at IS NULL",
    )
    .bind(personId, ownerUserId)
    .first<{ cnt: number }>();
  const activeCount = Number(row?.cnt ?? 0);

  if (activeCount > 0) {
    return {
      ok: false,
      activeCount,
      error: `"${existing.name}" còn ${activeCount} giao dịch. Hãy đổi tên hoặc gộp sang người đúng trước khi xoá.`,
    };
  }

  await db.batch([
    db
      .prepare("DELETE FROM aliases WHERE person_id = ? AND owner_user_id = ?")
      .bind(personId, ownerUserId),
    db
      .prepare(
        `DELETE FROM settlement_entries
          WHERE settlement_id IN (SELECT id FROM settlements WHERE person_id = ? AND owner_user_id = ?)
             OR entry_id IN (SELECT id FROM entries WHERE person_id = ? AND owner_user_id = ? AND deleted_at IS NOT NULL)`,
      )
      .bind(personId, ownerUserId, personId, ownerUserId),
    db
      .prepare(
        "DELETE FROM entries WHERE person_id = ? AND owner_user_id = ? AND deleted_at IS NOT NULL",
      )
      .bind(personId, ownerUserId),
    db
      .prepare("DELETE FROM settlements WHERE person_id = ? AND owner_user_id = ?")
      .bind(personId, ownerUserId),
    db
      .prepare("DELETE FROM people WHERE id = ? AND owner_user_id = ?")
      .bind(personId, ownerUserId),
  ]);

  return { ok: true };
}

export async function listAliases(
  db: D1Database,
  ownerUserId: number,
): Promise<Alias[]> {
  const res = await db
    .prepare("SELECT alias_norm, person_id FROM aliases WHERE owner_user_id = ?")
    .bind(ownerUserId)
    .all<Alias>();
  return res.results ?? [];
}

export async function getPersonById(
  db: D1Database,
  ownerUserId: number,
  id: number,
): Promise<Person | null> {
  return await db
    .prepare(
      "SELECT id, name, name_norm FROM people WHERE id = ? AND owner_user_id = ?",
    )
    .bind(id, ownerUserId)
    .first<Person>();
}

export async function getOrCreatePerson(
  db: D1Database,
  ownerUserId: number,
  displayName: string,
): Promise<{ person: Person; isNew: boolean }> {
  const cleanName = displayName.trim().replace(/\s+/g, " ");
  const norm = normalizeName(cleanName);
  if (!norm) {
    throw new Error("Person name cannot be empty.");
  }

  const existing = await db
    .prepare(
      "SELECT id, name, name_norm FROM people WHERE owner_user_id = ? AND name_norm = ?",
    )
    .bind(ownerUserId, norm)
    .first<Person>();
  if (existing) {
    return { person: existing, isNew: false };
  }

  await db
    .prepare(
      "INSERT OR IGNORE INTO people (owner_user_id, name, name_norm) VALUES (?, ?, ?)",
    )
    .bind(ownerUserId, cleanName, norm)
    .run();

  const created = await db
    .prepare(
      "SELECT id, name, name_norm FROM people WHERE owner_user_id = ? AND name_norm = ?",
    )
    .bind(ownerUserId, norm)
    .first<Person>();

  if (!created) {
    throw new Error(`Failed to create person: ${cleanName}`);
  }
  return { person: created, isNew: true };
}

export async function saveAlias(
  db: D1Database,
  ownerUserId: number,
  aliasText: string,
  personId: number,
): Promise<void> {
  const norm = normalizeName(aliasText);
  if (!norm) return;
  await db
    .prepare(
      "INSERT OR REPLACE INTO aliases (owner_user_id, alias_norm, person_id) VALUES (?, ?, ?)",
    )
    .bind(ownerUserId, norm, personId)
    .run();
}

export async function insertEntries(
  db: D1Database,
  ownerUserId: number,
  inputs: ResolvedEntryInput[],
  nowIso: string = new Date().toISOString(),
): Promise<{ entries: EntryRow[]; newPersonIds: number[] }> {
  const newPersonIds: number[] = [];
  const preparedRows: Array<{
    person_id: number;
    person_name: string;
    kind: EntryKind;
    amount: number;
    note: string;
    entry_date: string;
    photo_file_id: string | null;
    source_update_id: number | null;
  }> = [];

  for (const input of inputs) {
    let personId = input.person_id;
    let personName = input.person_name;

    if (personId === null) {
      const { person, isNew } = await getOrCreatePerson(
        db,
        ownerUserId,
        input.person_name,
      );
      personId = person.id;
      personName = person.name;
      if (isNew && !newPersonIds.includes(person.id)) {
        newPersonIds.push(person.id);
      }
    } else {
      const existing = await getPersonById(db, ownerUserId, personId);
      if (!existing) {
        throw new Error(`Person ${personId} does not belong to owner.`);
      }
      personName = existing.name;
    }

    if (input.save_alias_from) {
      await saveAlias(db, ownerUserId, input.save_alias_from, personId);
    }

    preparedRows.push({
      person_id: personId,
      person_name: personName,
      kind: input.kind,
      amount: Math.round(input.amount),
      note: input.note.trim(),
      entry_date: input.entry_date,
      photo_file_id: input.photo_file_id,
      source_update_id: input.source_update_id,
    });
  }

  if (preparedRows.length === 0) {
    return { entries: [], newPersonIds };
  }

  const stmts = preparedRows.map((row) =>
    db
      .prepare(
        `INSERT INTO entries
          (owner_user_id, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id, settlement_id, deleted_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .bind(
        ownerUserId,
        row.person_id,
        row.kind,
        row.amount,
        row.note,
        row.entry_date,
        row.photo_file_id,
        row.source_update_id,
        nowIso,
      ),
  );

  const results = await db.batch(stmts);
  const entries: EntryRow[] = preparedRows.map((row, idx) => ({
    id: Number(results[idx]?.meta?.last_row_id ?? 0),
    person_id: row.person_id,
    person_name: row.person_name,
    kind: row.kind,
    amount: row.amount,
    note: row.note,
    entry_date: row.entry_date,
    photo_file_id: row.photo_file_id,
    source_update_id: row.source_update_id,
    settlement_id: null,
    deleted_at: null,
    created_at: nowIso,
  }));

  return { entries, newPersonIds };
}

export async function getEntriesByIds(
  db: D1Database,
  ownerUserId: number,
  ids: number[],
): Promise<EntryRow[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const res = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.owner_user_id = ? AND e.id IN (${placeholders})
        ORDER BY e.id ASC`,
    )
    .bind(ownerUserId, ...ids)
    .all<EntryRow>();
  return res.results ?? [];
}

export async function softDeleteEntries(
  db: D1Database,
  ownerUserId: number,
  ids: number[],
  nowIso: string = new Date().toISOString(),
): Promise<number> {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(",");
  const res = await db
    .prepare(
      `UPDATE entries SET deleted_at = ?
        WHERE owner_user_id = ? AND id IN (${placeholders}) AND deleted_at IS NULL`,
    )
    .bind(nowIso, ownerUserId, ...ids)
    .run();
  return Number(res.meta?.changes ?? 0);
}

export async function restoreEntries(
  db: D1Database,
  ownerUserId: number,
  ids: number[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => "?").join(",");
  const res = await db
    .prepare(
      `UPDATE entries SET deleted_at = NULL
        WHERE owner_user_id = ? AND id IN (${placeholders}) AND deleted_at IS NOT NULL`,
    )
    .bind(ownerUserId, ...ids)
    .run();
  return Number(res.meta?.changes ?? 0);
}

export async function flipEntries(
  db: D1Database,
  ownerUserId: number,
  ids: number[],
): Promise<EntryRow[]> {
  const current = await getEntriesByIds(db, ownerUserId, ids);
  const active = current.filter((e) => e.deleted_at === null);
  if (active.length === 0) return current;

  const stmts = active.map((entry) =>
    db
      .prepare(
        "UPDATE entries SET kind = ? WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL",
      )
      .bind(flipKind(entry.kind), entry.id, ownerUserId),
  );
  await db.batch(stmts);
  return await getEntriesByIds(db, ownerUserId, ids);
}

export async function updateEntry(
  db: D1Database,
  ownerUserId: number,
  id: number,
  patch: {
    amount?: number;
    note?: string;
    kind?: EntryKind;
    person_id?: number;
    entry_date?: string;
    photo_file_id?: string | null;
  },
): Promise<EntryRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.amount !== undefined) {
    sets.push("amount = ?");
    params.push(Math.round(patch.amount));
  }
  if (patch.note !== undefined) {
    sets.push("note = ?");
    params.push(patch.note.trim());
  }
  if (patch.kind !== undefined) {
    sets.push("kind = ?");
    params.push(patch.kind);
  }
  if (patch.person_id !== undefined) {
    const targetPerson = await getPersonById(db, ownerUserId, patch.person_id);
    if (!targetPerson) return null;
    sets.push("person_id = ?");
    params.push(patch.person_id);
  }
  if (patch.entry_date !== undefined) {
    sets.push("entry_date = ?");
    params.push(patch.entry_date);
  }
  if (patch.photo_file_id !== undefined) {
    sets.push("photo_file_id = ?");
    params.push(patch.photo_file_id);
  }

  if (sets.length > 0) {
    params.push(id, ownerUserId);
    await db
      .prepare(
        `UPDATE entries SET ${sets.join(", ")} WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
      )
      .bind(...params)
      .run();
  }

  const rows = await getEntriesByIds(db, ownerUserId, [id]);
  return rows[0] ?? null;
}

export async function getOpenBalances(
  db: D1Database,
  ownerUserId: number,
): Promise<PersonBalance[]> {
  const res = await db
    .prepare(
      `SELECT p.id AS person_id,
              p.name AS person_name,
              COALESCE(SUM(CASE WHEN e.kind = 'lend' THEN e.amount ELSE 0 END), 0) AS lend_total,
              COALESCE(SUM(CASE WHEN e.kind = 'borrow' THEN e.amount ELSE 0 END), 0) AS borrow_total,
              COALESCE(SUM(CASE WHEN e.kind = 'payment_in' THEN e.amount ELSE 0 END), 0) AS payment_in_total,
              COALESCE(SUM(CASE WHEN e.kind = 'payment_out' THEN e.amount ELSE 0 END), 0) AS payment_out_total,
              COALESCE(SUM(CASE
                WHEN e.kind = 'lend' THEN e.amount
                WHEN e.kind = 'borrow' THEN -e.amount
                WHEN e.kind = 'payment_in' THEN -e.amount
                WHEN e.kind = 'payment_out' THEN e.amount
                ELSE 0 END), 0) AS net,
              COUNT(e.id) AS open_count
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.owner_user_id = ?
          AND e.settlement_id IS NULL
          AND e.deleted_at IS NULL
        GROUP BY p.id, p.name
       HAVING open_count > 0
        ORDER BY ABS(net) DESC, p.name ASC`,
    )
    .bind(ownerUserId)
    .all<PersonBalance>();
  return (res.results ?? []).map((row) => ({
    ...row,
    lend_total: Number(row.lend_total),
    borrow_total: Number(row.borrow_total),
    payment_in_total: Number(row.payment_in_total),
    payment_out_total: Number(row.payment_out_total),
    net: Number(row.net),
    open_count: Number(row.open_count),
  }));
}

export async function getRecentEntries(
  db: D1Database,
  ownerUserId: number,
  limit = 10,
): Promise<EntryRow[]> {
  const res = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.owner_user_id = ?
          AND e.deleted_at IS NULL
        ORDER BY e.id DESC
        LIMIT ?`,
    )
    .bind(ownerUserId, limit)
    .all<EntryRow>();
  return res.results ?? [];
}

// ==================== DRAFTS (PER-OWNER) ====================

function generateDraftId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createDraft(
  db: D1Database,
  ownerUserId: number,
  payload: DraftPayload,
  ttlSeconds = 600,
  now: Date = new Date(),
): Promise<string> {
  const id = generateDraftId();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  await db
    .prepare(
      "INSERT INTO drafts (id, owner_user_id, payload, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(id, ownerUserId, JSON.stringify(payload), expiresAt)
    .run();
  return id;
}

export async function getDraft(
  db: D1Database,
  ownerUserId: number,
  id: string,
  now: Date = new Date(),
): Promise<DraftPayload | null> {
  const row = await db
    .prepare(
      "SELECT payload, expires_at FROM drafts WHERE id = ? AND owner_user_id = ?",
    )
    .bind(id, ownerUserId)
    .first<{ payload: string; expires_at: string }>();
  if (!row) return null;
  if (row.expires_at < now.toISOString()) {
    await deleteDraft(db, ownerUserId, id);
    return null;
  }
  return JSON.parse(row.payload) as DraftPayload;
}

export async function updateDraft(
  db: D1Database,
  ownerUserId: number,
  id: string,
  payload: DraftPayload,
  ttlSeconds = 600,
  now: Date = new Date(),
): Promise<void> {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
  await db
    .prepare(
      "UPDATE drafts SET payload = ?, expires_at = ? WHERE id = ? AND owner_user_id = ?",
    )
    .bind(JSON.stringify(payload), expiresAt, id, ownerUserId)
    .run();
}

export async function deleteDraft(
  db: D1Database,
  ownerUserId: number,
  id: string,
): Promise<void> {
  await db
    .prepare("DELETE FROM drafts WHERE id = ? AND owner_user_id = ?")
    .bind(id, ownerUserId)
    .run();
}

export async function findActiveDraftByType<T extends DraftPayload["type"]>(
  db: D1Database,
  ownerUserId: number,
  type: T,
  now: Date = new Date(),
): Promise<{ id: string; payload: Extract<DraftPayload, { type: T }> } | null> {
  const res = await db
    .prepare(
      "SELECT id, payload, expires_at FROM drafts WHERE owner_user_id = ? AND expires_at >= ? ORDER BY expires_at DESC LIMIT 20",
    )
    .bind(ownerUserId, now.toISOString())
    .all<{ id: string; payload: string; expires_at: string }>();

  for (const row of res.results ?? []) {
    try {
      const parsed = JSON.parse(row.payload) as DraftPayload;
      if (parsed.type === type) {
        return {
          id: row.id,
          payload: parsed as Extract<DraftPayload, { type: T }>,
        };
      }
    } catch {
      // Skip malformed draft
    }
  }
  return null;
}
