import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * Real in-memory SQLite implementation of the Cloudflare D1Database interface
 * using Node's built-in node:sqlite module, initialized with actual migrations.
 */
export function createSqliteD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const m1 = readFileSync(
    resolve(process.cwd(), "migrations/0001_spike.sql"),
    "utf8",
  );
  const m2 = readFileSync(
    resolve(process.cwd(), "migrations/0002_core_schema.sql"),
    "utf8",
  );
  const m3 = readFileSync(
    resolve(process.cwd(), "migrations/0003_import_external_id.sql"),
    "utf8",
  );
  const m4 = readFileSync(
    resolve(process.cwd(), "migrations/0004_multi_tenant.sql"),
    "utf8",
  );
  const m5 = readFileSync(
    resolve(process.cwd(), "migrations/0005_phase6_subscription.sql"),
    "utf8",
  );
  sqlite.exec(m1);
  sqlite.exec(m2);
  sqlite.exec(m3);
  sqlite.exec(m4);
  sqlite.exec(m5);

  interface InternalStmt {
    query: string;
    params: SQLInputValue[];
    bind(...args: unknown[]): InternalStmt;
    run(): Promise<D1Result>;
    first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
    all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  }

  function makeStatement(query: string): InternalStmt {
    const stmt: InternalStmt = {
      query,
      params: [],
      bind(...args: unknown[]) {
        stmt.params = args.map((v) =>
          v === undefined ? null : (v as SQLInputValue),
        );
        return stmt;
      },
      async run() {
        const prepared = sqlite.prepare(stmt.query);
        const info = prepared.run(...stmt.params);
        return {
          success: true,
          results: [],
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            changed_db: Number(info.changes) > 0,
            changes: Number(info.changes),
          },
        };
      },
      async first<T = Record<string, unknown>>(col?: string) {
        const prepared = sqlite.prepare(stmt.query);
        const row = prepared.get(...stmt.params) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (col) return (row[col] ?? null) as T;
        return { ...row } as T;
      },
      async all<T = Record<string, unknown>>() {
        const prepared = sqlite.prepare(stmt.query);
        const rows = prepared.all(...stmt.params).map((r) => ({ ...r })) as T[];
        return {
          success: true,
          results: rows,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
    };
    return stmt;
  }

  const db = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch(statements: InternalStmt[]) {
      const results: D1Result[] = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of statements) {
          results.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  } as unknown as D1Database;

  return { db, sqlite };
}
