import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo } from "../src/bot/core-bot";
import { getOpenBalances, insertEntries } from "../src/db/ledger";
import { ensureAdminBootstrapped, getUserById } from "../src/db/users";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { sendWeeklyBackup } from "../src/ledger/export";
import { computeTelegramInitDataHash } from "../src/utils/telegram-auth";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const BOT_TOKEN = "123456789:TEST_BOT_TOKEN";
const ADMIN_ID = 100001;
const MEMBER_ID = 200002;
const NOW_DATE = new Date("2026-12-24T12:00:00Z");
const NOW_SEC = Math.floor(NOW_DATE.getTime() / 1000);

const MOCK_BOT_INFO: BotInfo = {
  id: 999999,
  is_bot: true,
  first_name: "TeamDebtBot",
  username: "team_debt_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

async function makeAuthHeaders(userId: number): Promise<Record<string, string>> {
  const pairs: Array<[string, string]> = [
    ["auth_date", String(NOW_SEC - 10)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: userId, first_name: `User${userId}` })],
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = await computeTelegramInitDataHash(
    pairs.map(([k, v]) => `${k}=${v}`).join("\n"),
    BOT_TOKEN,
  );
  const sp = new URLSearchParams();
  for (const [k, v] of pairs) sp.set(k, v);
  sp.set("hash", hash);
  return { "X-Telegram-Init-Data": sp.toString() };
}

describe("Phase 5 migration 0004 data preservation", () => {
  it("migrates populated single-tenant DB (with people, aliases, entries, settlements, settlement_entries) cleanly with zero FK errors and claims rows for admin", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON;");
    sqlite.exec(
      readFileSync(resolve(process.cwd(), "migrations/0001_spike.sql"), "utf8"),
    );
    sqlite.exec(
      readFileSync(resolve(process.cwd(), "migrations/0002_core_schema.sql"), "utf8"),
    );
    sqlite.exec(
      readFileSync(
        resolve(process.cwd(), "migrations/0003_import_external_id.sql"),
        "utf8",
      ),
    );

    // Seed realistic pre-Phase-5 production rows
    sqlite.exec(`
      INSERT INTO people (id, name, name_norm) VALUES (1, 'Minh', 'minh'), (2, 'Nam', 'nam');
      INSERT INTO aliases (alias_norm, person_id) VALUES ('a minh', 1);
      INSERT INTO settlements (id, person_id, month, net, status, created_at, paid_at)
        VALUES (1, 1, NULL, 100000, 'issued', '2026-12-24T00:00:00Z', NULL);
      INSERT INTO entries (id, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id, settlement_id, deleted_at, created_at, external_id)
        VALUES (1, 1, 'lend', 100000, 'ăn trưa', '2026-12-24', 'fid_1', 10, NULL, NULL, '2026-12-24T00:00:00Z', NULL),
               (2, 2, 'borrow', 50000, 'cafe', '2026-12-24', NULL, 11, NULL, NULL, '2026-12-24T00:00:00Z', 'v1:GD-1');
      INSERT INTO settlement_entries (settlement_id, entry_id) VALUES (1, 1);
    `);

    // Apply 0004_multi_tenant.sql with foreign_keys ON!
    sqlite.exec(
      readFileSync(resolve(process.cwd(), "migrations/0004_multi_tenant.sql"), "utf8"),
    );

    // Apply Phase 6 migration 0005 on top of 0004 as well
    sqlite.exec(
      readFileSync(
        resolve(process.cwd(), "migrations/0005_phase6_subscription.sql"),
        "utf8",
      ),
    );

    // Zero foreign key violations!
    const fkIssues = sqlite.prepare("PRAGMA foreign_key_check;").all();
    expect(fkIssues).toHaveLength(0);

    // All rows & IDs preserved intact
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS c FROM people").get() as { c: number }).c,
    ).toBe(2);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }).c,
    ).toBe(2);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS c FROM settlement_entries").get() as { c: number }).c,
    ).toBe(1);

    // Wrap sqlite as D1 and run ensureAdminBootstrapped -> claims all legacy owner_user_id=0 rows!
    const makeStmt = (query: string) => {
      let params: SQLInputValue[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          params = args.map((v) => (v === undefined ? null : (v as SQLInputValue)));
          return stmt;
        },
        async run() {
          const info = sqlite.prepare(query).run(...params);
          return {
            success: true,
            results: [],
            meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
          };
        },
        async first<T>() {
          const r = sqlite.prepare(query).get(...params);
          return (r ? { ...r } : null) as T | null;
        },
        async all<T>() {
          return {
            success: true,
            results: sqlite.prepare(query).all(...params).map((r) => ({ ...r })) as T[],
            meta: {},
          };
        },
      };
      return stmt;
    };
    const db = {
      prepare: makeStmt,
      async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
        const res = [];
        for (const s of stmts) res.push(await s.run());
        return res;
      },
    } as unknown as D1Database;

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(ADMIN_ID),
      BANK_ID: "VCB",
      BANK_ACCOUNT_NO: "0123456789",
      BANK_ACCOUNT_NAME: "NGUYEN VAN A",
      STATIC_QR_FILE_ID: "static_qr_admin",
    };

    const admin = await ensureAdminBootstrapped(db, env, NOW_DATE.toISOString());
    expect(admin?.role).toBe("admin");
    expect(admin?.bank_id).toBe("VCB");
    expect(admin?.static_qr_file_id).toBe("static_qr_admin");

    const adminBalances = await getOpenBalances(db, ADMIN_ID);
    expect(adminBalances).toHaveLength(2);
    expect(adminBalances.find((b) => b.person_name === "Minh")?.net).toBe(100000);
    expect(adminBalances.find((b) => b.person_name === "Nam")?.net).toBe(-50000);
  });
});

describe("Phase 5 multi-tenant team approval, strict isolation, settings, and quota", () => {
  it("handles new member /start -> admin 1-tap approval -> isolated ledgers, own settings, /qr/:slug, AI quota, and weekly backups", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(ADMIN_ID),
      OPENROUTER_API_KEY: "or-key",
      BANK_ID: "VCB",
      BANK_ACCOUNT_NO: "0123456789",
      BANK_ACCOUNT_NAME: "NGUYEN VAN A",
      WORKER_URL: "https://example.workers.dev",
    };

    const botCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      botCalls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("openrouter.ai")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        kind: "lend",
                        people: ["Minh"],
                        amount: 75000,
                        amount_is_total: true,
                        split: "none",
                        include_me: null,
                        split_divisor: null,
                        note: "cơm",
                        date: "2026-12-24",
                      },
                    ],
                    unclear: null,
                    is_bank_notification: false,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/sendPhoto")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { photo: [{ file_id: "member_qr_fid_888" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/sendDocument") || url.includes("/sendMessage")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/getFile?")) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_path: "photos/member_qr.jpg" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/file/bot")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const app = createApp({
      botOptions: {
        botInfo: MOCK_BOT_INFO,
        apiTransformer: transformer,
        now: () => NOW_DATE,
      },
      fetchImpl: fetchMock,
      awaitWebhookProcessing: true,
    });

    const sendWebhook = (update: Update) =>
      app.request(
        "/webhook",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": "sec",
          },
          body: JSON.stringify(update),
        },
        env,
      );

    // 1. New team member sends /start -> pending request created, Admin notified
    await sendWebhook({
      update_id: 1,
      message: {
        message_id: 1,
        date: NOW_SEC,
        chat: { id: MEMBER_ID, type: "private", first_name: "Lan" },
        from: { id: MEMBER_ID, is_bot: false, first_name: "Lan", username: "lan_team" },
        text: "/start",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    } as Update);

    expect((await getUserById(db, MEMBER_ID))?.status).toBe("pending");
    // Pending member cannot access Mini App API yet (401)
    const memberHeaders = await makeAuthHeaders(MEMBER_ID);
    expect(
      (await app.request("/api/app/bootstrap", { headers: memberHeaders }, env)).status,
    ).toBe(401);

    // 2. Admin approves member with 1 tap (adm:ok:<MEMBER_ID>)
    await sendWebhook({
      update_id: 2,
      callback_query: {
        id: "cb-adm",
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        chat_instance: "c1",
        data: `adm:ok:${MEMBER_ID}`,
        message: {
          message_id: 99,
          date: NOW_SEC,
          chat: { id: ADMIN_ID, type: "private", first_name: "Admin" },
          text: "pending",
        },
      },
    } as Update);

    expect((await getUserById(db, MEMBER_ID))?.status).toBe("active");

    // 3. BOTH Admin and Member record a friend named "Minh" (no collision, 100% isolated!)
    await insertEntries(db, ADMIN_ID, [
      {
        person_id: null,
        person_name: "Minh",
        kind: "lend",
        amount: 500000,
        note: "admin secret note",
        entry_date: "2026-12-24",
        photo_file_id: "admin_private_bill",
        source_update_id: 10,
      },
    ]);

    await sendWebhook({
      update_id: 3,
      message: {
        message_id: 3,
        date: NOW_SEC,
        chat: { id: MEMBER_ID, type: "private", first_name: "Lan" },
        from: { id: MEMBER_ID, is_bot: false, first_name: "Lan" },
        text: "chi hộ Minh 75k cơm",
      },
    } as Update);

    const adminHeaders = await makeAuthHeaders(ADMIN_ID);
    const adminBoot = (await (
      await app.request("/api/app/bootstrap", { headers: adminHeaders }, env)
    ).json()) as {
      balances: Array<{ person_name: string; net: number }>;
      teamUsers: unknown[];
    };
    const memberBoot = (await (
      await app.request("/api/app/bootstrap", { headers: memberHeaders }, env)
    ).json()) as {
      balances: Array<{ person_name: string; net: number }>;
      aiUsage: { used: number; limit: number };
      teamUsers?: unknown[];
    };

    // Admin sees ONLY 500k; Member sees ONLY 75k and cannot see teamUsers!
    expect(adminBoot.balances).toHaveLength(1);
    expect(adminBoot.balances[0]?.net).toBe(500000);
    expect(adminBoot.teamUsers).toHaveLength(2);

    expect(memberBoot.balances).toHaveLength(1);
    expect(memberBoot.balances[0]?.net).toBe(75000);
    expect(memberBoot.aiUsage.used).toBe(1);
    expect(memberBoot.teamUsers).toBeUndefined();

    // Member CANNOT view Admin's bill photo (entry #1 belongs to Admin -> 404!)
    const crossPhoto = await app.request(
      "/api/app/entries/1/photo",
      { headers: memberHeaders },
      env,
    );
    expect(crossPhoto.status).toBe(404);

    // 4. Member configures their OWN bank settings & uploads their OWN static QR
    const setRes = await app.request(
      "/api/app/settings",
      {
        method: "PATCH",
        headers: { ...memberHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          bank_id: "MB",
          bank_account_no: "999888777",
          bank_account_name: "TRAN THI LAN",
          transfer_owner_name: "Lan",
        }),
      },
      env,
    );
    expect(setRes.status).toBe(200);

    const qrForm = new FormData();
    qrForm.append(
      "photo",
      new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }),
      "lan-qr.jpg",
    );
    const qrUpload = await app.request(
      "/api/app/settings/static-qr",
      { method: "POST", headers: memberHeaders, body: qrForm },
      env,
    );
    expect(qrUpload.status).toBe(200);
    const qrUploadedBody = (await qrUpload.json()) as {
      user: { qr_slug: string; static_qr_url: string };
    };
    expect(qrUploadedBody.user.static_qr_url).toContain(
      `/qr/${qrUploadedBody.user.qr_slug}`,
    );

    // Public /qr/<slug> serves Member's static QR page & download
    const slugPage = await app.request(
      `/qr/${qrUploadedBody.user.qr_slug}`,
      {},
      env,
    );
    expect(slugPage.status).toBe(200);
    const slugDl = await app.request(
      `/qr/${qrUploadedBody.user.qr_slug}/download`,
      {},
      env,
    );
    expect(slugDl.status).toBe(200);

    // 5. Weekly backup sends private CSV to BOTH Admin and Member (2 documents!)
    const backup = await sendWeeklyBackup(env, {
      fetchImpl: fetchMock,
      now: NOW_DATE,
    });
    expect(backup.ok).toBe(true);
    expect(backup.sentCount).toBe(2);
  });
});
