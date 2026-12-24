import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { ParsedMessage } from "../src/ai/parser";
import type { BotInfo } from "../src/bot/core-bot";
import {
  getOpenBalances,
  getOrCreatePerson,
  getRecentEntries,
  listAliases,
} from "../src/db/ledger";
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

function mockOpenRouter(parsed: ParsedMessage): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(parsed) } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makeTextUpdate(updateId: number, userId: number, text: string): Update {
  const cmd = text.match(/^\/[a-zA-Z0-9_]+/);
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1766500000,
      chat: { id: userId, type: "private", first_name: "User" },
      from: { id: userId, is_bot: false, first_name: "User" },
      text,
      ...(cmd
        ? {
            entities: [{ type: "bot_command", offset: 0, length: cmd[0].length }],
          }
        : {}),
    } as NonNullable<Update["message"]>,
  };
}

function makeCallbackUpdate(
  updateId: number,
  userId: number,
  data: string,
): Update {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: userId, is_bot: false, first_name: "User" },
      chat_instance: "inst-1",
      data,
      message: {
        message_id: 50,
        date: 1766500000,
        chat: { id: userId, type: "private", first_name: "User" },
        text: "prev",
      },
    } as NonNullable<Update["callback_query"]>,
  };
}

function extractCallbackData(
  payload: Record<string, unknown> | undefined,
): string[] {
  const markup = payload?.reply_markup as
    | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
    | undefined;
  const result: string[] = [];
  for (const row of markup?.inline_keyboard ?? []) {
    for (const btn of row) {
      if (btn.callback_data) result.push(btn.callback_data);
    }
  }
  return result;
}

describe("Phase 1 core bot interactive flows", () => {
  it("saves immediately, supports undo -> restore -> flip in place, and keeps callback_data <= 64 bytes", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      OPENROUTER_API_KEY: "or-key",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouter({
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

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiMock,
      awaitWebhookProcessing: true,
    });

    const post = (update: Update) =>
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

    // 1. Save
    await post(makeTextUpdate(1, 1001, "chi hộ Minh 150k tiền cơm"));
    const sendMsg = calls.find((c) => c.method === "sendMessage");
    expect(String(sendMsg?.payload.text)).toContain("Minh");
    expect(String(sendMsg?.payload.text)).toContain("(mới)");
    const buttons = extractCallbackData(sendMsg?.payload);
    expect(buttons.length).toBe(3);
    for (const b of buttons) {
      expect(new TextEncoder().encode(b).length).toBeLessThanOrEqual(64);
    }

    const undoBtn = buttons.find((b) => b.startsWith("u:"))!;
    const flipBtn = buttons.find((b) => b.startsWith("f:"))!;

    // 2. Undo -> soft deletes and shows restore button
    await post(makeCallbackUpdate(2, 1001, undoBtn));
    expect(await getOpenBalances(db, 1001)).toHaveLength(0);
    const editAfterUndo = calls.filter((c) => c.method === "editMessageText").at(-1);
    const restoreBtn = extractCallbackData(editAfterUndo?.payload).find((b) =>
      b.startsWith("r:"),
    )!;
    expect(restoreBtn).toBeDefined();

    // 3. Restore -> brings entry back
    await post(makeCallbackUpdate(3, 1001, restoreBtn));
    expect((await getOpenBalances(db, 1001))[0]?.net).toBe(150000);

    // 4. Flip -> lend becomes borrow (-150000)
    await post(makeCallbackUpdate(4, 1001, flipBtn));
    expect((await getOpenBalances(db, 1001))[0]?.net).toBe(-150000);
    // Callback buttons never called AI again
    expect(aiMock).toHaveBeenCalledTimes(1);
  });

  it("asks when split include_me is null, then saves exact chosen amount", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      OPENROUTER_API_KEY: "or-key",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouter({
        items: [
          {
            kind: "lend",
            people: ["Nam", "Lan"],
            amount: 150000,
            amount_is_total: true,
            split: "equal",
            include_me: null,
            split_divisor: null,
            note: "ăn trưa",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiMock,
      awaitWebhookProcessing: true,
    });

    const post = (update: Update) =>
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

    await post(makeTextUpdate(10, 1001, "chi hộ Nam, Lan 150k chia đều"));
    // Nothing saved until user answers
    expect(await getRecentEntries(db, 1001, 10)).toHaveLength(0);

    const clarifyMsg = calls.find((c) => c.method === "sendMessage");
    expect(String(clarifyMsg?.payload.text)).toContain("50.000đ");
    expect(String(clarifyMsg?.payload.text)).toContain("75.000đ");

    const withoutMeBtn = extractCallbackData(clarifyMsg?.payload).find((b) =>
      b.endsWith(":s:0"),
    )!;
    await post(makeCallbackUpdate(11, 1001, withoutMeBtn));

    const saved = await getRecentEntries(db, 1001, 10);
    expect(saved).toHaveLength(2);
    expect(saved.every((e) => e.amount === 75000)).toBe(true);
  });

  it("asks on similar person name and remembers alias after confirmation", async () => {
    const { db } = createSqliteD1();
    const { person: minhAnh } = await getOrCreatePerson(db, 1001, "Minh Anh");

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      OPENROUTER_API_KEY: "or-key",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>().mockResolvedValue(
      mockOpenRouter({
        items: [
          {
            kind: "lend",
            people: ["Minh"],
            amount: 80000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "trà sữa",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      }),
    );

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiMock,
      awaitWebhookProcessing: true,
    });

    const post = (update: Update) =>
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

    await post(makeTextUpdate(20, 1001, "chi hộ Minh 80k trà sữa"));
    expect(await getRecentEntries(db, 1001, 10)).toHaveLength(0);

    const msg = calls.find((c) => c.method === "sendMessage");
    const pickExisting = extractCallbackData(msg?.payload).find((b) =>
      b.endsWith(`:p:${minhAnh.id}`),
    )!;
    expect(pickExisting).toBeDefined();

    await post(makeCallbackUpdate(21, 1001, pickExisting));
    const entries = await getRecentEntries(db, 1001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.person_id).toBe(minhAnh.id);

    const aliases = await listAliases(db, 1001);
    expect(aliases).toContainEqual({
      alias_norm: "minh",
      person_id: minhAnh.id,
    });
  });

  it("handles photo alone (10-min draft) and attaches file_id to next text message", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      OPENROUTER_API_KEY: "or-key",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input).includes("/getFile")) {
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }
      return mockOpenRouter({
        items: [
          {
            kind: "lend",
            people: ["Huy"],
            amount: 60000,
            amount_is_total: true,
            split: "none",
            include_me: null,
            split_divisor: null,
            note: "bún bò",
            date: "2026-12-23",
          },
        ],
        unclear: null,
        is_bank_notification: false,
      });
    });

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiMock,
      awaitWebhookProcessing: true,
    });

    const post = (update: Update) =>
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

    // Photo alone
    await post({
      update_id: 30,
      message: {
        message_id: 30,
        date: 1766500000,
        chat: { id: 1001, type: "private", first_name: "Owner" },
        from: { id: 1001, is_bot: false, first_name: "Owner" },
        photo: [
          { file_id: "small_id", file_unique_id: "u1", width: 90, height: 90 },
          { file_id: "best_photo_id", file_unique_id: "u2", width: 800, height: 600 },
        ],
      } as NonNullable<Update["message"]>,
    });

    // When Telegram getFile fails in test stub, zero OpenRouter calls happen and photo falls back to 10-min draft
    const openRouterCalls = aiMock.mock.calls.filter(([url]) =>
      String(url).includes("openrouter.ai"),
    );
    expect(openRouterCalls).toHaveLength(0);

    // Follow-up text attaches best_photo_id
    await post(makeTextUpdate(31, 1001, "chi hộ Huy 60k bún bò"));
    const entries = await getRecentEntries(db, 1001, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.photo_file_id).toBe("best_photo_id");
  });

  it("serves /no and /lichsu without calling AI and never guesses when AI fails", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      OPENROUTER_API_KEY: "or-key",
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const failingAiMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("upstream error", { status: 503 }));

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: failingAiMock,
      awaitWebhookProcessing: true,
    });

    const post = (update: Update) =>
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

    // /no and /lichsu must not call AI
    await post(makeTextUpdate(40, 1001, "/no"));
    await post(makeTextUpdate(41, 1001, "/lichsu"));
    expect(failingAiMock).not.toHaveBeenCalled();

    // AI failure -> saves nothing, offers Retry button
    await post(makeTextUpdate(42, 1001, "chi hộ Nam 50k"));
    expect(await getRecentEntries(db, 1001, 10)).toHaveLength(0);
    const errMsg = calls.filter((c) => c.method === "sendMessage").at(-1);
    expect(String(errMsg?.payload.text)).toContain("Không thể phân tích");
    expect(
      extractCallbackData(errMsg?.payload).some((b) => b.startsWith("rt:")),
    ).toBe(true);
  });
});
