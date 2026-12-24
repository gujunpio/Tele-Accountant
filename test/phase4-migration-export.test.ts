import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo } from "../src/bot/core-bot";
import { getOpenBalances, getRecentEntries } from "../src/db/ledger";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { generateLedgerCsv, sendWeeklyBackup } from "../src/ledger/export";
import {
  buildIdempotentImportSql,
  importV1RowsIntoD1,
  parseV1GiaoDichCsv,
} from "../src/ledger/v1-import";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const MOCK_BOT_INFO: BotInfo = {
  id: 999999,
  is_bot: true,
  first_name: "TestBot",
  username: "test_debt_bot",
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

const SAMPLE_V1_CSV = [
  "\uFEFFID,Ngay,Thang,Nguoi,Loai,SoTien,NoiDung,AnhBill,TrangThai,Nguon,TaoLuc",
  'GD-261201-001,2026-12-01,2026-12,Minh,chi_ho,"150,000","Tiền cơm, trà đá",,chua_chot,telegram,2026-12-01T05:00:00Z',
  "GD-261202-002,2026-12-02,2026-12,Minh,no,40000,Gửi xe,,chua_chot,telegram,2026-12-02T06:00:00Z",
  "GD-261203-003,2026-11-28,2026-11,Minh,chi_ho,500000,Tiền tháng cũ,,da_chot,miniapp,2026-11-28T09:00:00Z",
  "GD-261204-004,2026-12-04,2026-12,Hùng,no,200000,Vé xe,,chua_chot,telegram,2026-12-04T10:00:00Z",
  "GD-261205-005,2026-12-05,2026-12,Lan,chi_ho,1200000,Đặt phòng,,chua_chot,miniapp,2026-12-05T11:00:00Z",
  "GD-261206-006,2026-11-20,2026-11,Lan,no,300000,Cũ đã chốt,,da_chot,miniapp,2026-11-20T11:00:00Z",
].join("\r\n");

describe("Phase 4 v1 GiaoDich CSV migration", () => {
  it("dry run computes per-person open balances equal to v1 TongHop (excluding da_chot)", () => {
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);
    expect(parsed.rows).toHaveLength(6);
    expect(parsed.openCount).toBe(4);
    expect(parsed.closedCount).toBe(2);
    expect(parsed.skipped).toHaveLength(0);

    // Expected v1 TongHop balances:
    // Lan: +1,200,000 (300k da_chot ignored)
    // Hùng: -200,000
    // Minh: 150,000 - 40,000 = +110,000 (500k da_chot ignored)
    const byNorm = new Map(
      parsed.summaryByPerson.map((s) => [s.personNorm, s.openNet]),
    );
    expect(byNorm.get("lan")).toBe(1200000);
    expect(byNorm.get("hung")).toBe(-200000);
    expect(byNorm.get("minh")).toBe(110000);
  });

  it("running importV1RowsIntoD1 twice adds nothing on the second run and preserves v1 balances", async () => {
    const { db } = createSqliteD1();
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);

    const first = await importV1RowsIntoD1(db, 1001, parsed.rows);
    expect(first.insertedCount).toBe(6);
    expect(first.openInserted).toBe(4);
    expect(first.closedInserted).toBe(2);
    expect(first.skippedExistingCount).toBe(0);

    // Verify D1 open balances match v1 dry-run summary exactly
    const balancesAfterFirst = await getOpenBalances(db, 1001);
    const balMap = new Map(
      balancesAfterFirst.map((b) => [b.person_name, b.net]),
    );
    expect(balMap.get("Lan")).toBe(1200000);
    expect(balMap.get("Hùng")).toBe(-200000);
    expect(balMap.get("Minh")).toBe(110000);

    // Second import MUST add 0 rows
    const second = await importV1RowsIntoD1(db, 1001, parsed.rows);
    expect(second.insertedCount).toBe(0);
    expect(second.skippedExistingCount).toBe(6);

    const allEntries = await getRecentEntries(db, 1001, 50);
    expect(allEntries).toHaveLength(6);
    const balancesAfterSecond = await getOpenBalances(db, 1001);
    expect(balancesAfterSecond).toEqual(balancesAfterFirst);
  });

  it("generated idempotent SQL script produces identical balances and adds nothing when executed twice", async () => {
    const { db, sqlite } = createSqliteD1();
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);
    const sql = buildIdempotentImportSql(parsed.rows, 1001, "2026-12-23T12:00:00Z");

    sqlite.exec(sql);
    const count1 = (
      sqlite.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }
    ).c;
    expect(count1).toBe(6);

    // Execute exact same SQL script a second time
    sqlite.exec(sql);
    const count2 = (
      sqlite.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }
    ).c;
    expect(count2).toBe(6);

    const balances = await getOpenBalances(db, 1001);
    const balMap = new Map(balances.map((b) => [b.person_name, b.net]));
    expect(balMap.get("Lan")).toBe(1200000);
    expect(balMap.get("Hùng")).toBe(-200000);
    expect(balMap.get("Minh")).toBe(110000);
  });
});

describe("Phase 4 CSV export (/xuat) and weekly cron backup", () => {
  it("generates UTF-8 BOM CSV with escaped Vietnamese text and open/closed status", async () => {
    const { db } = createSqliteD1();
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);
    await importV1RowsIntoD1(db, 1001, parsed.rows);

    const exported = await generateLedgerCsv(
      db,
      1001,
      new Date("2026-12-23T10:00:00Z"),
    );
    expect(exported.csv.startsWith("\uFEFF")).toBe(true);
    expect(exported.filename).toBe("so-chi-ho-2026-12-23.csv");
    expect(exported.rowCount).toBe(6);
    expect(exported.openCount).toBe(4);
    expect(exported.closedCount).toBe(2);
    expect(exported.csv).toContain('"Tiền cơm, trà đá"');
    expect(exported.csv).toContain("da_chot");
    expect(exported.csv).toContain("chua_chot");
  });

  it("handles /xuat command by sending CSV document without calling AI", async () => {
    const { db } = createSqliteD1();
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);
    await importV1RowsIntoD1(db, 1001, parsed.rows);

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>();
    const app = createApp({
      botOptions: {
        botInfo: MOCK_BOT_INFO,
        apiTransformer: transformer,
        now: () => new Date("2026-12-23T10:00:00Z"),
      },
      fetchImpl: aiMock,
      awaitWebhookProcessing: true,
    });

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "sec",
        },
        body: JSON.stringify({
          update_id: 901,
          message: {
            message_id: 901,
            date: 1766500000,
            chat: { id: 1001, type: "private", first_name: "Owner" },
            from: { id: 1001, is_bot: false, first_name: "Owner" },
            text: "/xuat",
            entities: [{ type: "bot_command", offset: 0, length: 5 }],
          },
        } as Update),
      },
      env,
    );

    expect(aiMock).not.toHaveBeenCalled();
    const docCall = calls.find((c) => c.method === "sendDocument");
    expect(docCall).toBeDefined();
    expect(String(docCall?.payload.caption)).toContain("6");
  });

  it("sends weekly CSV backup via Telegram sendDocument in cron job", async () => {
    const { db } = createSqliteD1();
    const parsed = parseV1GiaoDichCsv(SAMPLE_V1_CSV);
    await importV1RowsIntoD1(db, 100001, parsed.rows);

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "100001",
    };

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res = await sendWeeklyBackup(env, {
      fetchImpl: fetchMock,
      now: new Date("2026-12-28T01:00:00Z"),
    });

    expect(res.ok).toBe(true);
    expect(res.rowCount).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/sendDocument");
  });
});
