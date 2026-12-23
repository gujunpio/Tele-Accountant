/**
 * Minimal in-memory D1 mock supporting processed_updates queries for unit tests.
 */
export function createMockD1(): {
  db: D1Database;
  processedUpdates: Set<number>;
} {
  const processedUpdates = new Set<number>();

  const db = {
    prepare(query: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async run() {
          if (query.includes("INSERT OR IGNORE INTO processed_updates")) {
            const updateId = Number(boundArgs[0]);
            const isNew = !processedUpdates.has(updateId);
            if (isNew) {
              processedUpdates.add(updateId);
            }
            return {
              success: true,
              meta: { changes: isNew ? 1 : 0 },
              results: [],
            };
          }
          return { success: true, meta: { changes: 0 }, results: [] };
        },
        async first<T>() {
          if (query.includes("FROM processed_updates")) {
            return {
              total: processedUpdates.size,
              db_time: "2026-12-23 17:00:00",
            } as T;
          }
          return null;
        },
        async all() {
          return { success: true, meta: {}, results: [] };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;

  return { db, processedUpdates };
}
