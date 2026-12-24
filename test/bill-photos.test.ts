import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo } from "../src/bot/core-bot";
import {
  getEntriesByIds,
  getOrCreatePerson,
  insertEntries,
} from "../src/db/ledger";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { computeTelegramInitDataHash } from "../src/utils/telegram-auth";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const BOT_TOKEN = "123456789:TEST_BOT_TOKEN";
const OWNER_ID = 100001;
const NOW_DATE = new Date("2026-12-24T10:00:00Z");
const NOW_SEC = Math.floor(NOW_DATE.getTime() / 1000);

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

async function makeSignedInitData(): Promise<string> {
  const pairs: Array<[string, string]> = [
    ["auth_date", String(NOW_SEC - 10)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: OWNER_ID, first_name: "Owner" })],
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = await computeTelegramInitDataHash(
    pairs.map(([k, v]) => `${k}=${v}`).join("\n"),
    BOT_TOKEN,
  );
  const sp = new URLSearchParams();
  for (const [k, v] of pairs) sp.set(k, v);
  sp.set("hash", hash);
  return sp.toString();
}

describe("Bill photo attach-later, view, and delete", () => {
  it("Mini App uploads, views via secure proxy, and removes a bill photo on an existing entry", async () => {
    const { db } = createSqliteD1();
    const { person } = await getOrCreatePerson(db, OWNER_ID, "Minh");
    const { entries } = await insertEntries(db, OWNER_ID, [
      {
        person_id: person.id,
        person_name: person.name,
        kind: "lend",
        amount: 150000,
        note: "cơm trưa",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 1,
      },
    ]);
    const entryId = entries[0]!.id;

    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const tgFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/sendPhoto")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              photo: [
                { file_id: "small_fid" },
                { file_id: "tg_bill_file_id_999" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/getFile?")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_path: "photos/bill_999.jpg" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/file/bot")) {
        return new Response(fakeJpeg, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(OWNER_ID),
    };
    const app = createApp({
      botOptions: { now: () => NOW_DATE },
      fetchImpl: tgFetch,
    });
    const initData = await makeSignedInitData();
    const authHeaders = { "X-Telegram-Init-Data": initData };

    // Unauthenticated photo view must return 401
    const unauth = await app.request(`/api/app/entries/${entryId}/photo`, {}, env);
    expect(unauth.status).toBe(401);

    // Viewing before upload returns 404
    const notYet = await app.request(
      `/api/app/entries/${entryId}/photo`,
      { headers: authHeaders },
      env,
    );
    expect(notYet.status).toBe(404);

    // Upload bill photo later
    const form = new FormData();
    form.append("photo", new Blob([fakeJpeg], { type: "image/jpeg" }), "bill.jpg");
    const uploadRes = await app.request(
      `/api/app/entries/${entryId}/photo`,
      { method: "POST", headers: authHeaders, body: form },
      env,
    );
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as {
      ok: boolean;
      entry: { photo_file_id: string };
    };
    expect(uploaded.entry.photo_file_id).toBe("tg_bill_file_id_999");

    // View photo through authenticated proxy
    const viewRes = await app.request(
      `/api/app/entries/${entryId}/photo`,
      { headers: authHeaders },
      env,
    );
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get("Content-Type")).toBe("image/jpeg");
    const bytes = new Uint8Array(await viewRes.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(fakeJpeg));

    // Delete photo reference
    const delRes = await app.request(
      `/api/app/entries/${entryId}/photo`,
      { method: "DELETE", headers: authHeaders },
      env,
    );
    expect(delRes.status).toBe(200);
    const afterDel = await getEntriesByIds(db, OWNER_ID, [entryId]);
    expect(afterDel[0]?.photo_file_id).toBeNull();
  });

  it("Bot supports attaching a photo later via edit menu AND via 1-tap quick-attach when sending a photo alone", async () => {
    const { db } = createSqliteD1();
    const { person } = await getOrCreatePerson(db, OWNER_ID, "Nam");
    const { entries } = await insertEntries(db, OWNER_ID, [
      {
        person_id: person.id,
        person_name: person.name,
        kind: "lend",
        amount: 90000,
        note: "cafe",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 1,
      },
      {
        person_id: person.id,
        person_name: person.name,
        kind: "lend",
        amount: 120000,
        note: "lẩu",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 2,
      },
    ]);
    const entry1Id = entries[0]!.id;
    const entry2Id = entries[1]!.id;

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const aiMock = vi.fn<typeof fetch>();
    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(OWNER_ID),
    };

    const app = createApp({
      botOptions: {
        botInfo: MOCK_BOT_INFO,
        apiTransformer: transformer,
        now: () => NOW_DATE,
      },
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

    // Path A: Edit menu -> "Thêm ảnh bill" -> send photo -> attaches directly to entry 1
    await post({
      update_id: 101,
      callback_query: {
        id: "cb-101",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: `ef:${entry1Id}:photo:0`,
        message: {
          message_id: 1,
          date: NOW_SEC,
          chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
          text: "edit",
        },
      },
    } as Update);

    await post({
      update_id: 102,
      message: {
        message_id: 102,
        date: NOW_SEC,
        chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        photo: [
          { file_id: "photo_for_entry1", file_unique_id: "u1", width: 800, height: 600 },
        ],
      },
    } as Update);

    expect((await getEntriesByIds(db, OWNER_ID, [entry1Id]))[0]?.photo_file_id).toBe(
      "photo_for_entry1",
    );

    // View bill photo via ep:<entry1Id>
    await post({
      update_id: 103,
      callback_query: {
        id: "cb-103",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: `ep:${entry1Id}`,
        message: {
          message_id: 2,
          date: NOW_SEC,
          chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
          text: "edit",
        },
      },
    } as Update);
    const viewCall = calls.find((c) => c.method === "sendPhoto");
    expect(viewCall?.payload.photo).toBe("photo_for_entry1");

    // Path B: Send photo alone -> tap 1-tap quick-attach button for entry 2
    await post({
      update_id: 104,
      message: {
        message_id: 104,
        date: NOW_SEC,
        chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        photo: [
          { file_id: "photo_for_entry2", file_unique_id: "u2", width: 800, height: 600 },
        ],
      },
    } as Update);

    const lastSend = calls.filter((c) => c.method === "sendMessage").at(-1);
    const markup = lastSend?.payload.reply_markup as {
      inline_keyboard?: Array<Array<{ callback_data?: string }>>;
    };
    const allCb = (markup?.inline_keyboard ?? [])
      .flat()
      .map((b) => b.callback_data ?? "");
    const attachEntry2Btn = allCb.find((cb) => cb.endsWith(`:${entry2Id}`));
    expect(attachEntry2Btn).toBeDefined();

    await post({
      update_id: 105,
      callback_query: {
        id: "cb-105",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: attachEntry2Btn!,
        message: {
          message_id: 3,
          date: NOW_SEC,
          chat: { id: OWNER_ID, type: "private", first_name: "Owner" },
          text: "photo",
        },
      },
    } as Update);

    expect((await getEntriesByIds(db, OWNER_ID, [entry2Id]))[0]?.photo_file_id).toBe(
      "photo_for_entry2",
    );
    // Zero OpenRouter AI calls across the entire attach-later flow (only Telegram getFile probe when photo has no caption)
    const openRouterCalls = aiMock.mock.calls.filter(([url]) =>
      String(url).includes("openrouter.ai"),
    );
    expect(openRouterCalls).toHaveLength(0);
  });
});
