import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo } from "../src/bot/core-bot";
import { getRecentEntries } from "../src/db/ledger";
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

function makeTextUpdate(
  updateId: number,
  userId: number,
  text: string,
  chatType: "private" | "group" = "private",
): Update {
  const commandMatch = text.match(/^\/[a-zA-Z0-9_]+/);
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1766500000,
      chat: { id: userId, type: chatType, first_name: "User" },
      from: { id: userId, is_bot: false, first_name: "User" },
      text,
      ...(commandMatch
        ? {
            entities: [
              { type: "bot_command", offset: 0, length: commandMatch[0].length },
            ],
          }
        : {}),
    } as NonNullable<Update["message"]>,
  };
}

function createMockTelegramRecorder() {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const transformer: Transformer = async (_prev, method, payload) => {
    calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
    return { ok: true, result: true } as never;
  };
  return { calls, transformer };
}

describe("Webhook security, deduplication, and spike endpoint", () => {
  it("rejects webhook requests with missing or invalid secret token", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "top-secret",
    };

    const { transformer } = createMockTelegramRecorder();
    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      awaitWebhookProcessing: true,
    });

    const res = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
        },
        body: JSON.stringify(makeTextUpdate(1, 1001, "xin chào")),
      },
      env,
    );

    expect(res.status).toBe(401);
  });

  it("deduplicates repeated update_id so resending creates no duplicate entry", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "top-secret",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      AI_PRIMARY_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
    };

    const { calls: telegramCalls, transformer } = createMockTelegramRecorder();
    const aiFetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      kind: "lend",
                      people: ["<b>Minh</b>"],
                      amount: 50000,
                      amount_is_total: true,
                      split: "none",
                      include_me: null,
                      split_divisor: null,
                      note: "cơm <script>",
                      date: "2026-12-23",
                    },
                  ],
                  unclear: null,
                  is_bank_notification: false,
                }),
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiFetchMock,
      awaitWebhookProcessing: true,
    });

    const update = makeTextUpdate(500, 1001, "chi hộ <b>Minh</b> 50k cơm <script>");
    const first = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(update),
      },
      env,
    );
    expect(first.status).toBe(200);
    expect(aiFetchMock).toHaveBeenCalledTimes(1);
    expect(await getRecentEntries(db, 10)).toHaveLength(1);

    // HTML escaping verified in confirmation card
    const sendMsg = telegramCalls.find((c) => c.method === "sendMessage");
    expect(String(sendMsg?.payload.text)).toContain("&lt;b&gt;Minh&lt;/b&gt;");
    expect(String(sendMsg?.payload.text)).toContain("&lt;script&gt;");

    // Resend exact same update_id -> no duplicate entry, no second AI call
    const second = await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(update),
      },
      env,
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    expect(aiFetchMock).toHaveBeenCalledTimes(1);
    expect(await getRecentEntries(db, 10)).toHaveLength(1);
  });

  it("ignores messages from unauthorized Telegram accounts and group chats completely", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "top-secret",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      AI_PRIMARY_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "or-key",
    };

    const { calls: telegramCalls, transformer } = createMockTelegramRecorder();
    const aiFetchMock = vi.fn<typeof fetch>();

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiFetchMock,
      awaitWebhookProcessing: true,
    });

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(makeTextUpdate(600, 2002, "chi hộ Nam 50k")),
      },
      env,
    );

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(makeTextUpdate(601, 1001, "chi hộ Nam 50k", "group")),
      },
      env,
    );

    expect(aiFetchMock).not.toHaveBeenCalled();
    expect(telegramCalls).toHaveLength(0);
    expect(await getRecentEntries(db, 10)).toHaveLength(0);
  });

  it("allows /myid when ALLOWED_TELEGRAM_USER_ID is unset and blocks other messages", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "top-secret",
    };

    const { calls: telegramCalls, transformer } = createMockTelegramRecorder();
    const aiFetchMock = vi.fn<typeof fetch>();
    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      fetchImpl: aiFetchMock,
      awaitWebhookProcessing: true,
    });

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(makeTextUpdate(701, 7777, "/myid")),
      },
      env,
    );

    await app.request(
      "/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify(makeTextUpdate(702, 7777, "hello")),
      },
      env,
    );

    expect(aiFetchMock).not.toHaveBeenCalled();
    const sentTexts = telegramCalls
      .filter((c) => c.method === "sendMessage")
      .map((c) => String(c.payload.text));
    expect(sentTexts[0]).toContain("7777");
    expect(sentTexts[1]).toContain("ALLOWED_TELEGRAM_USER_ID");
  });

  it("protects /api/spike/gemini-check and returns metrics", async () => {
    const { db } = createSqliteD1();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "top-secret",
      GEMINI_API_KEY: "gem-key",
    };

    const aiFetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ reply: "OK", word_count: 2 }) }],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const app = createApp({ fetchImpl: aiFetchMock });

    const unauth = await app.request(
      "/api/spike/gemini-check",
      { method: "POST" },
      env,
    );
    expect(unauth.status).toBe(401);

    const okRes = await app.request(
      "/api/spike/gemini-check",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "top-secret",
        },
        body: JSON.stringify({ text: "xin chào" }),
      },
      env,
    );
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as Record<string, unknown>;
    expect(json.ok).toBe(true);
  });
});
