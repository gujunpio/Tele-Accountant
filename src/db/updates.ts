export interface D1PingResult {
  ok: boolean;
  processedCount: number;
  dbTime: string;
  latencyMs: number;
}

/**
 * Atomically record a Telegram update_id.
 * Returns true if this is a new update, false if it was already processed.
 */
export async function markUpdateProcessed(
  db: D1Database,
  updateId: number,
  nowIso: string = new Date().toISOString(),
): Promise<boolean> {
  const result = await db
    .prepare(
      "INSERT OR IGNORE INTO processed_updates (update_id, created_at) VALUES (?, ?)",
    )
    .bind(updateId, nowIso)
    .run();

  return (result.meta?.changes ?? 0) > 0;
}

/**
 * Execute a lightweight parameterized D1 query and measure latency.
 */
export async function pingD1(db: D1Database): Promise<D1PingResult> {
  const startedAt = Date.now();
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS total, datetime('now') AS db_time FROM processed_updates",
    )
    .first<{ total: number; db_time: string }>();
  const latencyMs = Date.now() - startedAt;

  return {
    ok: true,
    processedCount: Number(row?.total ?? 0),
    dbTime: String(row?.db_time ?? ""),
    latencyMs,
  };
}
