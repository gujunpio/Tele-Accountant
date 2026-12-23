import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { computeTelegramInitDataHash } from "../src/utils/telegram-auth";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const BOT_TOKEN = "123456789:TEST_BOT_TOKEN";
const OWNER_ID = 100001;
const NOW_DATE = new Date("2026-12-23T12:00:00Z");
const NOW_SEC = Math.floor(NOW_DATE.getTime() / 1000);

async function makeSignedInitData(params: {
  userId?: number;
  authDate?: number;
  botToken?: string;
}): Promise<string> {
  const userId = params.userId ?? OWNER_ID;
  const authDate = params.authDate ?? NOW_SEC - 30;
  const botToken = params.botToken ?? BOT_TOKEN;

  const pairs: Array<[string, string]> = [
    ["auth_date", String(authDate)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: userId, first_name: "Owner" })],
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = await computeTelegramInitDataHash(dataCheckString, botToken);

  const sp = new URLSearchParams();
  for (const [k, v] of pairs) sp.set(k, v);
  sp.set("hash", hash);
  return sp.toString();
}

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: "webhook-sec",
    ALLOWED_TELEGRAM_USER_ID: String(OWNER_ID),
    BANK_ID: "VCB",
    BANK_ACCOUNT_NO: "0123456789",
    BANK_ACCOUNT_NAME: "NGUYEN VAN A",
  };
}

describe("Phase 3 Mini App API security (initData)", () => {
  it("returns 401 when initData is missing, tampered, expired, or from another user", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const app = createApp({ botOptions: { now: () => NOW_DATE } });

    // 1. Missing initData
    const rMissing = await app.request("/api/app/bootstrap", {}, env);
    expect(rMissing.status).toBe(401);

    // 2. Tampered hash
    const valid = await makeSignedInitData({});
    const tampered = valid.replace(/hash=[0-9a-f]{64}/, "hash=" + "a".repeat(64));
    const rTampered = await app.request(
      "/api/app/bootstrap",
      { headers: { "X-Telegram-Init-Data": tampered } },
      env,
    );
    expect(rTampered.status).toBe(401);

    // 3. Expired auth_date (older than 24h)
    const expired = await makeSignedInitData({ authDate: NOW_SEC - 90000 });
    const rExpired = await app.request(
      "/api/app/bootstrap",
      { headers: { "X-Telegram-Init-Data": expired } },
      env,
    );
    expect(rExpired.status).toBe(401);

    // 4. Signed for a different Telegram user
    const otherUser = await makeSignedInitData({ userId: 123456789 });
    const rOther = await app.request(
      "/api/app/bootstrap",
      { headers: { "X-Telegram-Init-Data": otherUser } },
      env,
    );
    expect(rOther.status).toBe(401);

    // 5. Valid owner initData succeeds
    const rOk = await app.request(
      "/api/app/bootstrap",
      { headers: { "X-Telegram-Init-Data": valid } },
      env,
    );
    expect(rOk.status).toBe(200);
    const body = (await rOk.json()) as { ok: boolean; bank: { bankId: string } };
    expect(body.ok).toBe(true);
    expect(body.bank.bankId).toBe("VCB");
  });
});

describe("Phase 3 Mini App end-to-end API flows", () => {
  it("creates split entries, edits, soft-deletes with undo restore, issues settlement, and sends PNG to chat", async () => {
    const { db } = createSqliteD1();
    const env = makeEnv(db);
    const initData = await makeSignedInitData({});
    const authHeaders = { "X-Telegram-Init-Data": initData };

    const tgFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const app = createApp({
      botOptions: { now: () => NOW_DATE },
      fetchImpl: tgFetch,
    });

    // 1. Create equal-split entry for Nam & Lan (150k / 3 with me = 50k each)
    const createRes = await app.request(
      "/api/app/entries",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "lend",
          amount: 150000,
          amountIsTotal: true,
          split: "equal",
          includeMe: true,
          personIds: [],
          newPersonNames: ["Nam", "Lan"],
          note: "ăn trưa",
          entryDate: "2026-12-23",
        }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      entries: Array<{ id: number; person_id: number; amount: number }>;
      balances: Array<{ person_id: number; net: number }>;
    };
    expect(created.entries).toHaveLength(2);
    expect(created.entries.every((e) => e.amount === 50000)).toBe(true);

    const namEntry = created.entries[0]!;
    const namId = namEntry.person_id;

    // 2. Edit Nam's entry to 75,000
    const patchRes = await app.request(
      `/api/app/entries/${namEntry.id}`,
      {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 75000, note: "ăn trưa + nước" }),
      },
      env,
    );
    expect(patchRes.status).toBe(200);

    // 3. Soft delete & restore (undo)
    const delRes = await app.request(
      `/api/app/entries/${namEntry.id}`,
      { method: "DELETE", headers: authHeaders },
      env,
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as {
      balances: Array<{ person_id: number }>;
    };
    expect(delBody.balances.find((b) => b.person_id === namId)).toBeUndefined();

    const restoreRes = await app.request(
      `/api/app/entries/${namEntry.id}/restore`,
      { method: "POST", headers: authHeaders },
      env,
    );
    expect(restoreRes.status).toBe(200);

    // 4. Preview & issue settlement for Nam
    const previewRes = await app.request(
      `/api/app/settlement/preview?personId=${namId}&month=all`,
      { headers: authHeaders },
      env,
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      totals: { net: number };
      vietQrUrl: string;
    };
    expect(preview.totals.net).toBe(75000);
    expect(preview.vietQrUrl).toContain("VCB-0123456789-compact2.png");

    const issueRes = await app.request(
      "/api/app/settlements",
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ personId: namId, month: null }),
      },
      env,
    );
    expect(issueRes.status).toBe(201);
    const issued = (await issueRes.json()) as { settlement: { id: number } };

    // 5. Upload canvas-rendered PNG invoice -> forwarded to Telegram sendPhoto
    const form = new FormData();
    form.append(
      "photo",
      new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
        type: "image/png",
      }),
      "invoice.png",
    );
    const sendImgRes = await app.request(
      `/api/app/settlements/${issued.settlement.id}/send-image`,
      { method: "POST", headers: authHeaders, body: form },
      env,
    );
    expect(sendImgRes.status).toBe(200);
    expect(tgFetch).toHaveBeenCalledTimes(1);
    expect(String(tgFetch.mock.calls[0]![0])).toContain("/sendPhoto");

    // 6. Mark paid
    const payRes = await app.request(
      `/api/app/settlements/${issued.settlement.id}/pay`,
      { method: "POST", headers: authHeaders },
      env,
    );
    expect(payRes.status).toBe(200);
    const payBody = (await payRes.json()) as {
      ok: boolean;
      balances: Array<{ person_id: number }>;
    };
    expect(payBody.ok).toBe(true);
    expect(payBody.balances.find((b) => b.person_id === namId)).toBeUndefined();
  });
});
