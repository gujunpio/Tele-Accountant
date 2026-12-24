import type { Transformer } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { BotInfo } from "../src/bot/core-bot";
import {
  getEntriesByIds,
  getOpenBalances,
  getOrCreatePerson,
  insertEntries,
  softDeleteEntries,
  updateEntry,
} from "../src/db/ledger";
import {
  getSettlementDetail,
  issueSettlement,
  markSettlementPaid,
  voidSettlement,
} from "../src/db/settlements";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { buildVietQrUrl, renderInvoice } from "../src/invoice/vietqr";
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

const BANK = {
  bankId: "VCB",
  accountNo: "0123456789",
  accountName: "NGUYEN VAN A",
};

describe("Phase 2 settlement snapshots and integrity", () => {
  it("entry added AFTER issuing an invoice stays OPEN after payment", async () => {
    const { db } = createSqliteD1();
    const { person: nam } = await getOrCreatePerson(db, 1001, "Nam");

    const { entries: initialEntries } = await insertEntries(db, 1001, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 100000,
        note: "cơm trưa",
        entry_date: "2026-12-20",
        photo_file_id: null,
        source_update_id: 1,
      },
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "borrow",
        amount: 25000,
        note: "gửi xe",
        entry_date: "2026-12-21",
        photo_file_id: null,
        source_update_id: 2,
      },
    ]);

    // Issue invoice -> snapshots the 2 entries (net = 75,000)
    const issued = await issueSettlement(db, 1001, nam.id, null);
    expect(issued).not.toBeNull();
    expect(issued!.settlement.net).toBe(75000);
    expect(issued!.entries).toHaveLength(2);

    // Add a NEW entry AFTER issuing the invoice
    const { entries: newerEntries } = await insertEntries(db, 1001, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 50000,
        note: "cafe chiều",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 3,
      },
    ]);

    // Mark the issued invoice paid
    const paidRes = await markSettlementPaid(db, 1001, issued!.settlement.id);
    expect(paidRes.status).toBe("paid");

    // Snapshotted entries are now closed with settlement_id
    const closedRows = await getEntriesByIds(
      db,
      1001,
      initialEntries.map((e) => e.id),
    );
    expect(closedRows.every((e) => e.settlement_id === issued!.settlement.id)).toBe(
      true,
    );

    // Newer entry MUST remain open!
    const newerRow = (await getEntriesByIds(db, 1001, [newerEntries[0]!.id]))[0];
    expect(newerRow?.settlement_id).toBeNull();

    // Open balance reflects ONLY the newer 50,000đ entry
    const balances = await getOpenBalances(db, 1001);
    expect(balances).toHaveLength(1);
    expect(balances[0]?.net).toBe(50000);
  });

  it("auto-voids invoice if a snapshotted entry is modified or deleted before payment", async () => {
    const { db } = createSqliteD1();
    const { person: minh } = await getOrCreatePerson(db, 1001, "Minh");
    const { entries } = await insertEntries(db, 1001, [
      {
        person_id: minh.id,
        person_name: minh.name,
        kind: "lend",
        amount: 150000,
        note: "ăn tối",
        entry_date: "2026-12-22",
        photo_file_id: null,
        source_update_id: 10,
      },
    ]);

    const issued = await issueSettlement(db, 1001, minh.id, null);
    // Edit amount after issuing
    await updateEntry(db, 1001, entries[0]!.id, { amount: 180000 });

    const res = await markSettlementPaid(db, 1001, issued!.settlement.id);
    expect(res.status).toBe("voided_stale");

    const updatedSettlement = await getSettlementDetail(db, 1001, issued!.settlement.id);
    expect(updatedSettlement?.settlement.status).toBe("void");
    // Entry remains open
    expect((await getOpenBalances(db, 1001))[0]?.net).toBe(180000);

    // Also test deletion case
    const issued2 = await issueSettlement(db, 1001, minh.id, null);
    await softDeleteEntries(db, 1001, [entries[0]!.id]);
    const res2 = await markSettlementPaid(db, 1001, issued2!.settlement.id);
    expect(res2.status).toBe("voided_stale");
  });

  it("auto-voids a second overlapping invoice if its entries were settled elsewhere", async () => {
    const { db } = createSqliteD1();
    const { person: lan } = await getOrCreatePerson(db, 1001, "Lan");
    await insertEntries(db, 1001, [
      {
        person_id: lan.id,
        person_name: lan.name,
        kind: "lend",
        amount: 200000,
        note: "vé",
        entry_date: "2026-12-20",
        photo_file_id: null,
        source_update_id: 20,
      },
    ]);

    const inv1 = await issueSettlement(db, 1001, lan.id, null);
    const inv2 = await issueSettlement(db, 1001, lan.id, "2026-12");

    expect((await markSettlementPaid(db, 1001, inv1!.settlement.id)).status).toBe("paid");
    expect((await markSettlementPaid(db, 1001, inv2!.settlement.id)).status).toBe(
      "voided_stale",
    );
  });

  it("voids an issued settlement cleanly while keeping entries open", async () => {
    const { db } = createSqliteD1();
    const { person: huy } = await getOrCreatePerson(db, 1001, "Huy");
    await insertEntries(db, 1001, [
      {
        person_id: huy.id,
        person_name: huy.name,
        kind: "borrow",
        amount: 80000,
        note: "xăng",
        entry_date: "2026-12-22",
        photo_file_id: null,
        source_update_id: 30,
      },
    ]);

    const inv = await issueSettlement(db, 1001, huy.id, null);
    const voided = await voidSettlement(db, 1001, inv!.settlement.id);
    expect(voided.ok).toBe(true);
    expect(voided.detail?.settlement.status).toBe("void");
    expect((await getOpenBalances(db, 1001))[0]?.net).toBe(-80000);
  });
});

describe("Phase 2 VietQR URL & invoice rendering", () => {
  it("generates valid VietQR URL for net > 0 and omits QR for net <= 0", async () => {
    const { db } = createSqliteD1();
    const { person: nam } = await getOrCreatePerson(db, 1001, "Nam");
    const { person: huy } = await getOrCreatePerson(db, 1001, "Huy");

    await insertEntries(db, 1001, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 75000,
        note: "ăn trưa",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 40,
      },
      {
        person_id: huy.id,
        person_name: huy.name,
        kind: "borrow",
        amount: 50000,
        note: "cafe",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 41,
      },
    ]);

    const namInv = await issueSettlement(db, 1001, nam.id, null);
    const renderedNam = renderInvoice(namInv!, BANK);
    expect(renderedNam.qrUrl).toContain(
      "https://img.vietqr.io/image/VCB-0123456789-compact2.png?",
    );
    expect(renderedNam.qrUrl).toContain("amount=75000");
    expect(renderedNam.qrUrl).toContain("accountName=NGUYEN+VAN+A");
    expect(renderedNam.memo).toBe("Nam - Chuyen khoan cho A");
    expect(renderedNam.splitRequired).toBe(false);

    // Direct URL builder check
    const directUrl = buildVietQrUrl({
      bank: BANK,
      amount: 75000,
      memo: "Nam - Chuyen khoan cho A",
    });
    expect(directUrl).toBe(
      "https://img.vietqr.io/image/VCB-0123456789-compact2.png?amount=75000&addInfo=Nam+-+Chuyen+khoan+cho+A&accountName=NGUYEN+VAN+A",
    );

    // net < 0 MUST NOT include user's QR
    const huyInv = await issueSettlement(db, 1001, huy.id, null);
    const renderedHuy = renderInvoice(huyInv!, BANK);
    expect(renderedHuy.qrUrl).toBeNull();
    expect(renderedHuy.fullTextHtml).toContain("Bạn cần trả");
    expect(renderedHuy.fullTextHtml).toContain("50.000đ");
  });

  it("splits invoice into text + QR photo when caption exceeds 1024 chars", async () => {
    const { db } = createSqliteD1();
    const { person: minh } = await getOrCreatePerson(db, 1001, "Minh");
    const manyEntries = Array.from({ length: 30 }, (_, i) => ({
      person_id: minh.id,
      person_name: minh.name,
      kind: "lend" as const,
      amount: 25000,
      note: `Chi tiết khoản chi hộ dài số ${i + 1} ngày hôm đó`,
      entry_date: "2026-12-23",
      photo_file_id: null,
      source_update_id: 100 + i,
    }));
    await insertEntries(db, 1001, manyEntries);

    const inv = await issueSettlement(db, 1001, minh.id, null);
    const rendered = renderInvoice(inv!, BANK);
    expect(rendered.qrUrl).not.toBeNull();
    expect(rendered.splitRequired).toBe(true);
    expect(rendered.shortCaptionHtml.length).toBeLessThan(1024);
  });

  it("runs /chot -> person -> period -> VietQR photo -> Mark Paid via Telegram bot", async () => {
    const { db } = createSqliteD1();
    const { person: nam } = await getOrCreatePerson(db, 1001, "Nam");
    await insertEntries(db, 1001, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 120000,
        note: "lẩu",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 200,
      },
    ]);

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: "1001",
      BANK_ID: BANK.bankId,
      BANK_ACCOUNT_NO: BANK.accountNo,
      BANK_ACCOUNT_NAME: BANK.accountName,
    };

    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const transformer: Transformer = async (_prev, method, payload) => {
      calls.push({ method, payload: (payload ?? {}) as Record<string, unknown> });
      return { ok: true, result: true } as never;
    };

    const app = createApp({
      botOptions: { botInfo: MOCK_BOT_INFO, apiTransformer: transformer },
      awaitWebhookProcessing: true,
    });

    const send = (update: Update) =>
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

    // 1. /chot
    await send({
      update_id: 301,
      message: {
        message_id: 301,
        date: 1766500000,
        chat: { id: 1001, type: "private", first_name: "Owner" },
        from: { id: 1001, is_bot: false, first_name: "Owner" },
        text: "/chot",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      } as NonNullable<Update["message"]>,
    });

    // 2. Pick Nam
    await send({
      update_id: 302,
      callback_query: {
        id: "cb1",
        from: { id: 1001, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: `st:p:${nam.id}`,
        message: {
          message_id: 1,
          date: 1766500000,
          chat: { id: 1001, type: "private", first_name: "Owner" },
          text: "picker",
        },
      } as NonNullable<Update["callback_query"]>,
    });

    // 3. Pick "all"
    await send({
      update_id: 303,
      callback_query: {
        id: "cb2",
        from: { id: 1001, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: `st:m:${nam.id}:all`,
        message: {
          message_id: 1,
          date: 1766500000,
          chat: { id: 1001, type: "private", first_name: "Owner" },
          text: "month",
        },
      } as NonNullable<Update["callback_query"]>,
    });

    const photoCall = calls.find((c) => c.method === "sendPhoto");
    expect(photoCall).toBeDefined();
    expect(String(photoCall?.payload.photo)).toContain("qr.sepay.vn/img?");
    expect(String(photoCall?.payload.photo)).toContain("acc=0123456789");
    expect(String(photoCall?.payload.photo)).toContain("bank=VCB");
    expect(String(photoCall?.payload.photo)).toContain("template=compact");
    expect(String(photoCall?.payload.caption)).toContain("120.000đ");

    // 4. Tap "Đã thanh toán" on the photo invoice
    await send({
      update_id: 304,
      callback_query: {
        id: "cb3",
        from: { id: 1001, is_bot: false, first_name: "Owner" },
        chat_instance: "c1",
        data: "sp:1",
        message: {
          message_id: 2,
          date: 1766500000,
          chat: { id: 1001, type: "private", first_name: "Owner" },
          photo: [{ file_id: "qr", file_unique_id: "u", width: 300, height: 300 }],
          caption: "invoice",
        },
      } as NonNullable<Update["callback_query"]>,
    });

    const editCaption = calls.find((c) => c.method === "editMessageCaption");
    expect(editCaption).toBeDefined();
    expect(String(editCaption?.payload.caption)).toContain("ĐÃ THANH TOÁN");
    expect(await getOpenBalances(db, 1001)).toHaveLength(0);
  });

  it("serves public /qr viewer, /qr/image, /qr/download and includes static QR link on net > 0 invoices", async () => {
    const { db } = createSqliteD1();
    const { person: nam } = await getOrCreatePerson(db, 1001, "Nam");
    await insertEntries(db, 1001, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 100000,
        note: "cơm",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 500,
      },
    ]);

    const inv = await issueSettlement(db, 1001, nam.id, null);
    const rendered = renderInvoice(
      inv!,
      BANK,
      "https://example.workers.dev/qr",
    );
    expect(rendered.fullTextHtml).toContain("https://example.workers.dev/qr");
    expect(rendered.shortCaptionHtml).toContain("https://example.workers.dev/qr");

    const fakeJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/getFile?")) {
        return new Response(
          JSON.stringify({ ok: true, result: { file_path: "photos/static_qr.jpg" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/file/bot")) {
        return new Response(fakeJpg, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_WEBHOOK_SECRET: "sec",
      STATIC_QR_FILE_ID: "static_qr_fid_123",
      WORKER_URL: "https://example.workers.dev",
    };
    const app = createApp({ fetchImpl: mockFetch });

    const pageRes = await app.request("/qr", {}, env);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("/qr/download");

    const dlRes = await app.request("/qr/download", {}, env);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("Content-Type")).toBe("image/jpeg");
    expect(dlRes.headers.get("Content-Disposition")).toContain("attachment");
  });
});
