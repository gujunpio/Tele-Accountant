import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { ParsedMessage } from "../src/ai/parser";
import type { BotInfo } from "../src/bot/core-bot";
import { getOpenBalances, getRecentEntries } from "../src/db/ledger";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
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

function mockOpenRouterResponse(parsed: ParsedMessage): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(parsed) } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makeUpdate(updateId: number, text: string, extra?: Record<string, unknown>): Update {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1766500000,
      chat: { id: 100001, type: "private", first_name: "Owner" },
      from: { id: 100001, is_bot: false, first_name: "Owner" },
      text,
      ...extra,
    } as NonNullable<Update["message"]>,
  };
}

function createHarness(aiMock: typeof fetch) {
  const { db } = createSqliteD1();
  const env: Env = {
    DB: db,
    TELEGRAM_BOT_TOKEN: "123:ABC",
    TELEGRAM_WEBHOOK_SECRET: "secret-key",
    ALLOWED_TELEGRAM_USER_ID: "100001",
    OPENROUTER_API_KEY: "or-key",
  };
  const sent: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const transformer: Transformer = async (_prev, method, payload) => {
    sent.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
    return { ok: true, result: true } as never;
  };
  const app = createApp({
    botOptions: {
      botInfo: MOCK_BOT_INFO,
      apiTransformer: transformer,
      now: () => new Date("2026-12-23T10:00:00Z"),
    },
    fetchImpl: aiMock,
    awaitWebhookProcessing: true,
  });

  async function sendText(updateId: number, text: string, extra?: Record<string, unknown>) {
    return await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "secret-key",
        },
        body: JSON.stringify(makeUpdate(updateId, text, extra)),
      },
      env,
    );
  }

  return { db, env, sent, sendText };
}

describe("Section 5 minimum message fixtures", () => {
  it("1. chi hộ Minh 150k tiền cơm -> lend 150000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "lend",
            people: ["Minh"],
            amount: 150000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "tiền cơm",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(1, "chi hộ Minh 150k tiền cơm");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      person_name: "Minh",
      kind: "lend",
      amount: 150000,
      note: "tiền cơm",
    });
  });

  it("2. nợ Hùng 200k vé xe -> borrow 200000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "borrow",
            people: ["Hùng"],
            amount: 200000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "vé xe",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(2, "nợ Hùng 200k vé xe");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      person_name: "Hùng",
      kind: "borrow",
      amount: 200000,
      note: "vé xe",
    });
  });

  it("3. Lan nợ mình 1tr2 -> lend 1200000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "lend",
            people: ["Lan"],
            amount: 1200000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(3, "Lan nợ mình 1tr2");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      person_name: "Lan",
      kind: "lend",
      amount: 1200000,
    });
  });

  it("4. Nam trả mình 100k -> payment_in 100000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "payment_in",
            people: ["Nam"],
            amount: 100000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(4, "Nam trả mình 100k");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries[0]).toMatchObject({
      person_name: "Nam",
      kind: "payment_in",
      amount: 100000,
    });
  });

  it("5. mình trả Huy 50k -> payment_out 50000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "payment_out",
            people: ["Huy"],
            amount: 50000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(5, "mình trả Huy 50k");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries[0]).toMatchObject({
      person_name: "Huy",
      kind: "payment_out",
      amount: 50000,
    });
  });

  it("6. trả hộ Nam, Lan ăn trưa 150k chia 3 -> two lends of 50000 in one card", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "lend",
            people: ["Nam", "Lan"],
            amount: 150000,
            amount_is_total: true,
            split: "equal",
            include_me: true,
            split_divisor: 3,
            note: "ăn trưa",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sent, sendText } = createHarness(aiMock);
    await sendText(6, "trả hộ Nam, Lan ăn trưa 150k chia 3");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => [e.person_name, e.kind, e.amount]).sort()).toEqual([
      ["Lan", "lend", 50000],
      ["Nam", "lend", 50000],
    ]);
    // One confirmation card for both entries
    expect(sent.filter((s) => s.method === "sendMessage")).toHaveLength(1);
  });

  it("7. chia đôi 90k với Nam -> lend 45000", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "lend",
            people: ["Nam"],
            amount: 90000,
            amount_is_total: true,
            split: "equal",
            include_me: true,
            split_divisor: 2,
            note: "",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sendText } = createHarness(aiMock);
    await sendText(7, "chia đôi 90k với Nam");
    const entries = await getRecentEntries(db, 100001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      person_name: "Nam",
      kind: "lend",
      amount: 45000,
    });
  });

  it("8. several lines in one message -> all saved in one card", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "lend",
            people: ["Minh"],
            amount: 50000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "cafe",
            date: "2026-12-23",
          },
          {
            kind: "borrow",
            people: ["Hùng"],
            amount: 120000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "xăng",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const { db, sent, sendText } = createHarness(aiMock);
    await sendText(8, "chi hộ Minh 50k cafe\nnợ Hùng 120k xăng");
    const balances = await getOpenBalances(db, 100001);
    expect(balances).toHaveLength(2);
    expect(sent.filter((s) => s.method === "sendMessage")).toHaveLength(1);
  });

  it("9. message with no amount -> nothing saved", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [],
        unclear: "Không có số tiền",
        is_bank_notification: false,
      }),
    );

    const { db, sent, sendText } = createHarness(aiMock);
    await sendText(9, "hôm nay đi ăn với Minh vui quá");
    expect(await getRecentEntries(db, 100001, 10)).toHaveLength(0);
    const msg = sent.find((s) => s.method === "sendMessage");
    expect(String(msg?.payload.text)).toContain("chưa lưu");
  });

  it("10. forwarded bank notification text -> draft, always confirm (nothing saved until confirmed)", async () => {
    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouterResponse({
        items: [
          {
            kind: "payment_in",
            people: ["Nam"],
            amount: 100000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "chuyển khoản",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: true,
      }),
    );

    const { db, sent, sendText } = createHarness(aiMock);
    await sendText(
      10,
      "SD TK 0123456789 +100,000 VND luc 14:00. ND: NAM tra tien com",
    );
    // Nothing saved yet!
    expect(await getRecentEntries(db, 100001, 10)).toHaveLength(0);
    const msg = sent.find((s) => s.method === "sendMessage");
    expect(String(msg?.payload.text)).toContain("ngân hàng");
    expect(String(msg?.payload.text)).toContain("Chưa lưu");
  });
});
