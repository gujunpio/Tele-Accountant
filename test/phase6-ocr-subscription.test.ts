import { describe, expect, it } from "vitest";
import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { createApp } from "../src/index";
import type { BotInfo } from "../src/bot/core-bot";
import { parseMessageWithAi } from "../src/ai/parser";
import {
  consumeDailyAiQuota,
  createPendingUser,
  ensureAdminBootstrapped,
  getMonthlyAiUsageMap,
  getUserById,
  setUserStatus,
} from "../src/db/users";
import { getOpenBalances } from "../src/db/ledger";
import { buildRenewalTransferMemo } from "../src/invoice/vietqr";
import { sendDailyRenewalReminders } from "../src/ledger/subscription";
import type { Env } from "../src/env";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const BOT_TOKEN = "123456:TEST_TOKEN";
const WEBHOOK_SECRET = "test-secret";
const ADMIN_ID = 100001;
const MEMBER_ID = 200002;

const TEST_BOT_INFO = {
  id: 999999,
  is_bot: true as const,
  first_name: "TestAccountantBot",
  username: "test_accountant_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as BotInfo;

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ALLOWED_TELEGRAM_USER_ID: String(ADMIN_ID),
    OPENROUTER_API_KEY: "admin-key-secret",
    OPENROUTER_TEAM_API_KEY: "team-key-secret",
    OPENROUTER_MODEL: "google/gemini-2.5-flash-lite",
    OPENROUTER_VISION_MODEL: "google/gemini-2.5-flash-lite",
    OPENROUTER_FALLBACK_MODEL: "qwen/qwen3-vl-30b-a3b-instruct",
    BANK_ID: "VCB",
    BANK_ACCOUNT_NO: "0123456789",
    BANK_ACCOUNT_NAME: "NGUYEN VAN HIEU",
    WORKER_URL: "https://example.workers.dev",
  };
}

async function signInitData(
  botToken: string,
  user: { id: number; first_name: string; username?: string },
  authDate: number,
): Promise<string> {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));

  const sorted = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const enc = new TextEncoder();
  const secretKey = await crypto.subtle.importKey(
    "raw",
    enc.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const derived = await crypto.subtle.sign(
    "HMAC",
    secretKey,
    enc.encode(botToken),
  );
  const dataKey = await crypto.subtle.importKey(
    "raw",
    derived,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", dataKey, enc.encode(sorted));
  const hash = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  params.set("hash", hash);
  return params.toString();
}

describe("Phase 6: Dual OpenRouter Keys, Vision OCR & 30-Day Subscription", () => {
  it("routes Admin vs Member to separate OpenRouter keys and falls back on 429", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const seen: Array<{ auth: string | null; model: string }> = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
      seen.push({ auth: headers.get("Authorization"), model: body.model });

      // Simulate rate limit on primary model for Member -> should fallback to openai/gpt-4.1-mini
      if (body.model === "google/gemini-2.5-flash-lite" && seen.length === 2) {
        return new Response("rate limited", { status: 429 });
      }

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
                      amount: 50000,
                      note: "cafe",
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
    };

    const adminRes = await parseMessageWithAi({
      messageText: "chi hộ Minh 50k cafe",
      today: "2026-12-24",
      people: [],
      aliases: [],
      env,
      userRole: "admin",
      fetchImpl: mockFetch,
    });
    expect(adminRes.ok).toBe(true);
    expect(seen[0]).toEqual({
      auth: "Bearer admin-key-secret",
      model: "google/gemini-2.5-flash-lite",
    });

    const memberRes = await parseMessageWithAi({
      messageText: "chi hộ Minh 50k cafe",
      today: "2026-12-24",
      people: [],
      aliases: [],
      env,
      userRole: "user",
      fetchImpl: mockFetch,
    });
    expect(memberRes.ok).toBe(true);
    expect(memberRes.model).toBe("qwen/qwen3-vl-30b-a3b-instruct");
    expect(seen[1]).toEqual({
      auth: "Bearer team-key-secret",
      model: "google/gemini-2.5-flash-lite",
    });
    expect(seen[2]).toEqual({
      auth: "Bearer team-key-secret",
      model: "qwen/qwen3-vl-30b-a3b-instruct",
    });
  });

  it("supports unlimited AI quota (limit=0) while accurately tracking monthly AI usage", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    await ensureAdminBootstrapped(db, env, "2026-12-24T01:00:00Z");
    await createPendingUser(
      db,
      { telegramUserId: MEMBER_ID, displayName: "Lan", username: "lan" },
      "2026-12-24T01:00:00Z",
    );
    const member = await setUserStatus(
      db,
      MEMBER_ID,
      "active",
      "2026-12-24T01:00:00Z",
      "2026-12-24",
    );
    expect(member?.daily_ai_limit).toBe(0);

    for (let i = 0; i < 60; i++) {
      const q = await consumeDailyAiQuota(db, MEMBER_ID, "2026-12-24", 0);
      expect(q.allowed).toBe(true);
    }
    const monthly = await getMonthlyAiUsageMap(db, "2026-12");
    expect(monthly.get(MEMBER_ID)).toBe(60);
  });

  it("performs Vision OCR on a bill photo and asks interactively for direction + person to finish saving", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const fixedNow = new Date("2026-12-24T03:00:00Z");
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];

    const apiTransformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return {
        ok: true,
        result: {
          message_id: calls.length,
          date: Math.floor(fixedNow.getTime() / 1000),
          chat: { id: ADMIN_ID, type: "private", first_name: "Admin" },
        },
      } as never;
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/getFile")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_path: "photos/bill_01.jpg", file_size: 12000 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/file/bot")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      if (url.includes("openrouter.ai")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
        expect(body.model).toBe("google/gemini-2.5-flash-lite");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    is_receipt_or_transfer: true,
                    amount: 185000,
                    date: "2026-12-24",
                    note: "Highlands Coffee",
                    kind: null,
                    people: [],
                    is_bank_notification: false,
                    summary: "Hóa đơn Highlands Coffee 185.000đ",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const app = createApp({
      awaitWebhookProcessing: true,
      fetchImpl: mockFetch,
      botOptions: {
        botInfo: TEST_BOT_INFO,
        apiTransformer,
        fetchImpl: mockFetch,
        now: () => fixedNow,
      },
    });

    const postUpdate = async (update: Update) => {
      const res = await app.fetch(
        new Request("https://example.workers.dev/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
        env,
      );
      expect(res.status).toBe(200);
    };

    // 1. User sends bill photo with NO caption
    await postUpdate({
      update_id: 601,
      message: {
        message_id: 1,
        date: 1700000000,
        chat: { id: ADMIN_ID, type: "private", first_name: "Admin" },
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        photo: [
          {
            file_id: "BILL_PHOTO_123",
            file_unique_id: "u1",
            width: 800,
            height: 1200,
            file_size: 12000,
          },
        ],
      },
    });

    const ocrMsg = calls.find((c) => c.method === "sendMessage");
    expect(String(ocrMsg?.payload.text)).toContain("185.000đ");
    expect(String(ocrMsg?.payload.text)).toContain("Highlands Coffee");

    const kb = (ocrMsg?.payload.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    })?.inline_keyboard;
    const lendCallback = kb
      .flat()
      .find((b) => b.callback_data.endsWith(":lend"))?.callback_data;
    expect(lendCallback).toMatch(/^oc:k:.+:lend$/);

    // 2. User taps "➕ Mình chi hộ" -> bot asks for person
    await postUpdate({
      update_id: 602,
      callback_query: {
        id: "cb1",
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        chat_instance: "ci1",
        data: lendCallback!,
        message: {
          message_id: 1,
          date: 1700000001,
          chat: { id: ADMIN_ID, type: "private", first_name: "Admin" },
          text: "ocr",
        },
      },
    });

    const askPersonEdit = calls.find((c) => c.method === "editMessageText");
    expect(String(askPersonEdit?.payload.text)).toContain("liên quan tới ai");

    // 3. User replies with person's name "Minh" -> saved immediately with photo attached!
    await postUpdate({
      update_id: 603,
      message: {
        message_id: 2,
        date: 1700000002,
        chat: { id: ADMIN_ID, type: "private", first_name: "Admin" },
        from: { id: ADMIN_ID, is_bot: false, first_name: "Admin" },
        text: "Minh",
      },
    });

    const balances = await getOpenBalances(db, ADMIN_ID);
    expect(balances).toHaveLength(1);
    expect(balances[0]?.person_name).toBe("Minh");
    expect(balances[0]?.net).toBe(185000);

    const savedRow = await db
      .prepare("SELECT photo_file_id, note, entry_date FROM entries WHERE owner_user_id = ?")
      .bind(ADMIN_ID)
      .first<{ photo_file_id: string; note: string; entry_date: string }>();
    expect(savedRow?.photo_file_id).toBe("BILL_PHOTO_123");
    expect(savedRow?.note).toBe("Highlands Coffee");
    expect(savedRow?.entry_date).toBe("2026-12-24");
  });

  it("grants 30 free trial days, uses natural transfer memo, enforces expiry, reminds via cron, and extends 1-tap", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    let currentNow = new Date("2026-12-24T02:00:00Z"); // 2026-12-24 09:00 VN

    await ensureAdminBootstrapped(db, env, currentNow.toISOString());
    await createPendingUser(
      db,
      {
        telegramUserId: MEMBER_ID,
        displayName: "Trần Văn Bình",
        username: "binh",
      },
      currentNow.toISOString(),
    );

    // Approve member -> gets 30 free trial days (2026-12-24 + 30 = 2027-01-23)
    const approved = await setUserStatus(
      db,
      MEMBER_ID,
      "active",
      currentNow.toISOString(),
      "2026-12-24",
    );
    expect(approved?.plan).toBe("trial");
    expect(approved?.expires_at).toBe("2027-01-23");

    // Verify natural transfer memo (NO "GIAHAN" / "phi" / "thanh toan")
    const memo = buildRenewalTransferMemo(
      approved!.display_name,
      { bankId: "VCB", accountNo: "0123456789", accountName: "NGUYEN VAN HIEU" },
      "2026-12-24",
    );
    expect(memo).toBe("Tran Van Binh chuyen khoan Hieu 2412");
    expect(memo.toLowerCase()).not.toContain("giahan");
    expect(memo.toLowerCase()).not.toContain("gia han");
    expect(memo.toLowerCase()).not.toContain("phi");

    // Cron at 3 days remaining (2027-01-20) -> sends reminder once, skips duplicate same day
    const sentTelegramCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sentTelegramCalls.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const r1 = await sendDailyRenewalReminders(env, {
      now: new Date("2027-01-20T01:00:00Z"),
      fetchImpl: mockFetch,
    });
    expect(r1.remindedCount).toBe(1);
    expect(sentTelegramCalls[0]?.url).toContain("/sendPhoto");
    expect(String(sentTelegramCalls[0]?.body.caption)).toContain("19.000đ");
    expect(String(sentTelegramCalls[0]?.body.caption)).toContain(
      "Tran Van Binh chuyen khoan Hieu 2001",
    );

    const r1Dup = await sendDailyRenewalReminders(env, {
      now: new Date("2027-01-20T02:00:00Z"),
      fetchImpl: mockFetch,
    });
    expect(r1Dup.remindedCount).toBe(0);

    // Move past expiry date (2027-01-24) -> Mini App POST /entries returns 402, GET /bootstrap stays 200
    currentNow = new Date("2027-01-24T03:00:00Z");
    const app = createApp({
      awaitWebhookProcessing: true,
      fetchImpl: mockFetch,
      botOptions: {
        botInfo: TEST_BOT_INFO,
        now: () => currentNow,
        fetchImpl: mockFetch,
      },
    });

    const memberInitData = await signInitData(
      BOT_TOKEN,
      { id: MEMBER_ID, first_name: "Trần Văn Bình", username: "binh" },
      Math.floor(currentNow.getTime() / 1000),
    );
    const adminInitData = await signInitData(
      BOT_TOKEN,
      { id: ADMIN_ID, first_name: "Admin" },
      Math.floor(currentNow.getTime() / 1000),
    );

    const bootRes = await app.fetch(
      new Request("https://example.workers.dev/api/app/bootstrap", {
        headers: { "X-Telegram-Init-Data": memberInitData },
      }),
      env,
    );
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      user: { is_expired: boolean };
      subscription: { feeVnd: number; memo: string };
    };
    expect(bootJson.user.is_expired).toBe(true);
    expect(bootJson.subscription.feeVnd).toBe(19000);
    expect(bootJson.subscription.memo).toBe("Tran Van Binh chuyen khoan Hieu 2401");

    const blockedWrite = await app.fetch(
      new Request("https://example.workers.dev/api/app/entries", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": memberInitData,
        },
        body: JSON.stringify({
          kind: "lend",
          amount: 50000,
          newPersonNames: ["An"],
          note: "cafe",
        }),
      }),
      env,
    );
    expect(blockedWrite.status).toBe(402);

    // Admin updates fee to 29000 and extends member +30 days -> member unlocked immediately!
    const cfgRes = await app.fetch(
      new Request("https://example.workers.dev/api/app/admin/subscription-config", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": adminInitData,
        },
        body: JSON.stringify({ feeVnd: 29000, days: 30 }),
      }),
      env,
    );
    expect(cfgRes.status).toBe(200);

    const extRes = await app.fetch(
      new Request(
        `https://example.workers.dev/api/app/admin/users/${MEMBER_ID}/extend`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Init-Data": adminInitData,
          },
          body: JSON.stringify({ days: 30 }),
        },
      ),
      env,
    );
    expect(extRes.status).toBe(200);

    const refreshedMember = await getUserById(db, MEMBER_ID);
    expect(refreshedMember?.plan).toBe("pro");
    expect(refreshedMember?.expires_at).toBe("2027-02-23");

    const allowedWrite = await app.fetch(
      new Request("https://example.workers.dev/api/app/entries", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": memberInitData,
        },
        body: JSON.stringify({
          kind: "lend",
          amount: 50000,
          newPersonNames: ["An"],
          note: "cafe",
        }),
      }),
      env,
    );
    expect(allowedWrite.status).toBe(201);
  });
});
