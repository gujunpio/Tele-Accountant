import { Hono } from "hono";
import { z } from "zod";
import {
  deletePersonIfUnused,
  getEntriesByIds,
  getOpenBalances,
  getOrCreatePerson,
  getPersonById,
  insertEntries,
  listPeopleWithCounts,
  mergePerson,
  renamePerson,
  restoreEntries,
  softDeleteEntries,
  updateEntry,
} from "../db/ledger";
import {
  computeTotals,
  getOpenEntriesForPerson,
  getOpenMonthsForPerson,
  getSettlementDetail,
  issueSettlement,
  markSettlementPaid,
  voidSettlement,
} from "../db/settlements";
import type { Env } from "../env";
import { getStaticQrPageUrl } from "./static-qr";
import {
  buildInvoiceKeyboard,
  buildTelegramQrPhotoUrl,
  buildTransferMemo,
  buildVietQrUrl,
  formatPeriodLabel,
  getBankConfig,
} from "../invoice/vietqr";
import { computeEqualSplit } from "../ledger/split";
import type { EntryRow, ResolvedEntryInput } from "../ledger/types";
import { formatVnd, todayInVietnam } from "../utils/format";
import { escapeHtml } from "../utils/security";
import { verifyTelegramInitData } from "../utils/telegram-auth";

export interface MiniAppApiOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const CreateEntriesBodySchema = z.object({
  kind: z.enum(["lend", "borrow", "payment_in", "payment_out"]),
  amount: z.number().int().positive(),
  amountIsTotal: z.boolean().default(true),
  split: z.enum(["none", "equal"]).default("none"),
  includeMe: z.boolean().default(true),
  personIds: z.array(z.number().int().positive()).default([]),
  newPersonNames: z.array(z.string().trim().min(1).max(60)).default([]),
  note: z.string().max(300).default(""),
  entryDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

const PatchEntryBodySchema = z.object({
  amount: z.number().int().positive().optional(),
  note: z.string().max(300).optional(),
  kind: z.enum(["lend", "borrow", "payment_in", "payment_out"]).optional(),
  entry_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  person_id: z.number().int().positive().optional(),
  photo_file_id: z.string().min(1).max(300).nullable().optional(),
});

const CreateSettlementBodySchema = z.object({
  personId: z.number().int().positive(),
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .nullable()
    .optional(),
});

const RenamePersonBodySchema = z.object({
  name: z.string().trim().min(1).max(60),
});

const MergePersonBodySchema = z.object({
  targetPersonId: z.number().int().positive(),
  rememberAlias: z.boolean().optional().default(false),
});

async function getEntriesForPersonAll(
  db: D1Database,
  personId: number,
  limit = 100,
): Promise<EntryRow[]> {
  const res = await db
    .prepare(
      `SELECT e.id, e.person_id, p.name AS person_name, e.kind, e.amount, e.note,
              e.entry_date, e.photo_file_id, e.source_update_id, e.settlement_id,
              e.deleted_at, e.created_at
         FROM entries e
         JOIN people p ON p.id = e.person_id
        WHERE e.person_id = ?
          AND e.deleted_at IS NULL
        ORDER BY CASE WHEN e.settlement_id IS NULL THEN 0 ELSE 1 END ASC,
                 e.entry_date DESC, e.id DESC
        LIMIT ?`,
    )
    .bind(personId, limit)
    .all<EntryRow>();
  return res.results ?? [];
}

export function createMiniAppRouter(options: MiniAppApiOptions = {}) {
  const api = new Hono<{ Bindings: Env }>();
  const nowFn = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;

  // Enforce Telegram WebApp initData HMAC + freshness + ALLOWED_TELEGRAM_USER_ID on EVERY route
  api.use("*", async (c, next) => {
    const initData =
      c.req.header("X-Telegram-Init-Data") ??
      c.req.query("initData") ??
      undefined;

    const verified = await verifyTelegramInitData({
      initData,
      botToken: c.env.TELEGRAM_BOT_TOKEN,
      allowedUserId: c.env.ALLOWED_TELEGRAM_USER_ID,
      nowSeconds: Math.floor(nowFn().getTime() / 1000),
    });

    if (!verified.ok) {
      return c.json({ ok: false, error: verified.error }, 401);
    }

    await next();
  });

  // 1. Bootstrap screen data (1 API call for Ghi nhanh + Công nợ + Chốt sổ picker)
  api.get("/bootstrap", async (c) => {
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    const bank = getBankConfig(c.env);
    return c.json({
      ok: true,
      today: todayInVietnam(nowFn()),
      people,
      balances,
      bank,
    });
  });

  // 1b. Rename a person
  api.patch("/people/:id", async (c) => {
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = RenamePersonBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Tên mới không hợp lệ" }, 400);
    }

    const res = await renamePerson(c.env.DB, personId, parsed.data.name);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, person: res.person, people, balances });
  });

  // 1c. Merge a misidentified person into an existing person
  api.post("/people/:id/merge", async (c) => {
    const sourceId = Number(c.req.param("id"));
    if (!Number.isInteger(sourceId) || sourceId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = MergePersonBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Thiếu người đích để gộp" }, 400);
    }

    const res = await mergePerson(
      c.env.DB,
      sourceId,
      parsed.data.targetPersonId,
      parsed.data.rememberAlias,
    );
    if (!res.ok) {
      return c.json({ ok: false, error: res.error }, 400);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, target: res.target, people, balances });
  });

  // 1d. Delete an unused person suggestion (0 active entries)
  api.delete("/people/:id", async (c) => {
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    const res = await deletePersonIfUnused(c.env.DB, personId);
    if (!res.ok) {
      return c.json(
        { ok: false, error: res.error, activeCount: res.activeCount },
        409,
      );
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, people, balances });
  });

  // 2. Person detail screen (1 API call for tapping a person in Công nợ / Chốt sổ)
  api.get("/people/:id/entries", async (c) => {
    const personId = Number(c.req.param("id"));
    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid person ID" }, 400);
    }

    const person = await getPersonById(c.env.DB, personId);
    if (!person) {
      return c.json({ ok: false, error: "Person not found" }, 404);
    }

    const [entries, months] = await Promise.all([
      getEntriesForPersonAll(c.env.DB, personId, 120),
      getOpenMonthsForPerson(c.env.DB, personId),
    ]);
    const openEntries = entries.filter((e) => e.settlement_id === null);
    const totals = computeTotals(openEntries);

    return c.json({
      ok: true,
      person,
      entries,
      months,
      totals,
    });
  });

  // 3. Create 1..N entries from Ghi nhanh (code does all split arithmetic!)
  api.post("/entries", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = CreateEntriesBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: "Dữ liệu không hợp lệ", details: parsed.error.flatten() },
        400,
      );
    }

    const body = parsed.data;
    const targets: Array<{ personId: number | null; name: string }> = [];

    for (const pid of body.personIds) {
      const person = await getPersonById(c.env.DB, pid);
      if (person) {
        targets.push({ personId: person.id, name: person.name });
      }
    }
    for (const rawName of body.newPersonNames) {
      const { person } = await getOrCreatePerson(c.env.DB, rawName);
      if (!targets.some((t) => t.personId === person.id)) {
        targets.push({ personId: person.id, name: person.name });
      }
    }

    if (targets.length === 0) {
      return c.json(
        { ok: false, error: "Vui lòng chọn ít nhất một người." },
        400,
      );
    }

    const amounts =
      body.split === "equal" && body.amountIsTotal
        ? computeEqualSplit(body.amount, targets.length, body.includeMe)
        : targets.map(() => body.amount);

    const entryDate = body.entryDate ?? todayInVietnam(nowFn());
    const inputs: ResolvedEntryInput[] = [];
    for (let i = 0; i < targets.length; i++) {
      const amt = amounts[i] ?? 0;
      if (amt <= 0) continue;
      inputs.push({
        person_id: targets[i]!.personId,
        person_name: targets[i]!.name,
        kind: body.kind,
        amount: amt,
        note: body.note,
        entry_date: entryDate,
        photo_file_id: null,
        source_update_id: null,
      });
    }

    if (inputs.length === 0) {
      return c.json(
        { ok: false, error: "Số tiền sau khi chia phải lớn hơn 0đ." },
        400,
      );
    }

    const { entries } = await insertEntries(
      c.env.DB,
      inputs,
      nowFn().toISOString(),
    );
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);

    return c.json({ ok: true, entries, people, balances }, 201);
  });

  // 4. Update an entry
  api.patch("/entries/:id", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = PatchEntryBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Dữ liệu chỉnh sửa không hợp lệ" }, 400);
    }

    const updated = await updateEntry(c.env.DB, entryId, parsed.data);
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }

    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, entry: updated, people, balances });
  });

  // 5. Soft delete an entry (with undo support)
  api.delete("/entries/:id", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const changed = await softDeleteEntries(
      c.env.DB,
      [entryId],
      nowFn().toISOString(),
    );
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, deleted: changed > 0, entryId, people, balances });
  });

  // 6. Restore a soft-deleted entry (undo)
  api.post("/entries/:id/restore", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const changed = await restoreEntries(c.env.DB, [entryId]);
    const [people, balances] = await Promise.all([
      listPeopleWithCounts(c.env.DB),
      getOpenBalances(c.env.DB),
    ]);
    return c.json({ ok: true, restored: changed > 0, entryId, people, balances });
  });

  // 6b. View an entry's attached bill photo (proxied securely from Telegram file storage)
  api.get("/entries/:id/photo", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const rows = await getEntriesByIds(c.env.DB, [entryId]);
    const entry = rows[0];
    if (!entry || entry.deleted_at || !entry.photo_file_id) {
      return c.json({ ok: false, error: "Chưa có ảnh bill cho khoản này" }, 404);
    }

    const getFileRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(entry.photo_file_id)}`,
    );
    const getFileJson = (await getFileRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { file_path?: string };
      description?: string;
    };
    const filePath = getFileJson.result?.file_path;
    if (!getFileRes.ok || !getFileJson.ok || !filePath) {
      return c.json(
        {
          ok: false,
          error: `Không tải được thông tin ảnh từ Telegram: ${getFileJson.description ?? getFileRes.status}`,
        },
        502,
      );
    }

    const fileRes = await fetchImpl(
      `https://api.telegram.org/file/bot${c.env.TELEGRAM_BOT_TOKEN}/${filePath}`,
    );
    if (!fileRes.ok) {
      return c.json({ ok: false, error: "Không tải được ảnh bill" }, 502);
    }

    const ext = filePath.split(".").pop()?.toLowerCase();
    const fallbackType =
      ext === "png"
        ? "image/png"
        : ext === "webp"
          ? "image/webp"
          : "image/jpeg";
    const contentType =
      fileRes.headers.get("Content-Type")?.startsWith("image/")
        ? fileRes.headers.get("Content-Type")!
        : fallbackType;

    const bytes = await fileRes.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
      },
    });
  });

  // 6c. Upload or replace a bill photo for an existing entry (stored on Telegram, file_id saved in D1)
  api.post("/entries/:id/photo", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const rows = await getEntriesByIds(c.env.DB, [entryId]);
    const entry = rows[0];
    if (!entry || entry.deleted_at) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }

    const formData = await c.req.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") {
      return c.json({ ok: false, error: "Thiếu file ảnh bill" }, 400);
    }

    const chatId = c.env.ALLOWED_TELEGRAM_USER_ID?.trim();
    if (!chatId) {
      return c.json({ ok: false, error: "Missing chat ID" }, 500);
    }

    const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
    const caption = `📎 <b>Ảnh bill</b> cho khoản #${entry.id} • <b>${escapeHtml(entry.person_name)}</b> ${formatVnd(entry.amount)}${notePart}`;

    const tgForm = new FormData();
    tgForm.append("chat_id", chatId);
    tgForm.append("photo", file, `bill-${entry.id}.jpg`);
    tgForm.append("caption", caption);
    tgForm.append("parse_mode", "HTML");
    tgForm.append("disable_notification", "true");

    const tgRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      {
        method: "POST",
        body: tgForm,
      },
    );
    const tgJson = (await tgRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { photo?: Array<{ file_id: string }> };
      description?: string;
    };
    const photos = tgJson.result?.photo;
    const bestFileId = photos?.[photos.length - 1]?.file_id;
    if (!tgRes.ok || !tgJson.ok || !bestFileId) {
      return c.json(
        {
          ok: false,
          error: `Tải ảnh lên Telegram thất bại: ${tgJson.description ?? tgRes.status}`,
        },
        502,
      );
    }

    const updated = await updateEntry(c.env.DB, entryId, {
      photo_file_id: bestFileId,
    });

    return c.json({ ok: true, entry: updated });
  });

  // 6d. Remove bill photo reference from an entry
  api.delete("/entries/:id/photo", async (c) => {
    const entryId = Number(c.req.param("id"));
    if (!Number.isInteger(entryId) || entryId <= 0) {
      return c.json({ ok: false, error: "Invalid entry ID" }, 400);
    }

    const updated = await updateEntry(c.env.DB, entryId, {
      photo_file_id: null,
    });
    if (!updated) {
      return c.json({ ok: false, error: "Không tìm thấy giao dịch" }, 404);
    }

    return c.json({ ok: true, entry: updated });
  });

  // 7. Settlement preview (does not create DB record yet)
  api.get("/settlement/preview", async (c) => {
    const personId = Number(c.req.query("personId"));
    const monthParam = c.req.query("month")?.trim() || null;
    const month =
      monthParam && monthParam !== "all" && /^\d{4}-\d{2}$/.test(monthParam)
        ? monthParam
        : null;

    if (!Number.isInteger(personId) || personId <= 0) {
      return c.json({ ok: false, error: "Invalid personId" }, 400);
    }

    const person = await getPersonById(c.env.DB, personId);
    if (!person) {
      return c.json({ ok: false, error: "Person not found" }, 404);
    }

    const [entries, months] = await Promise.all([
      getOpenEntriesForPerson(c.env.DB, personId, month),
      getOpenMonthsForPerson(c.env.DB, personId),
    ]);
    const totals = computeTotals(entries);
    const bank = getBankConfig(c.env);
    const previewMemo =
      totals.net > 0 ? buildTransferMemo(person.name, bank) : null;

    return c.json({
      ok: true,
      person,
      month,
      periodLabel: formatPeriodLabel(month),
      months,
      entries,
      totals,
      bank,
      previewMemo,
      vietQrUrl:
        totals.net > 0 && bank && previewMemo
          ? buildVietQrUrl({ bank, amount: totals.net, memo: previewMemo })
          : null,
    });
  });

  // 8. Issue a real snapshotted settlement
  api.post("/settlements", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON" }, 400);
    }

    const parsed = CreateSettlementBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Dữ liệu không hợp lệ" }, 400);
    }

    const detail = await issueSettlement(
      c.env.DB,
      parsed.data.personId,
      parsed.data.month ?? null,
      nowFn().toISOString(),
    );
    if (!detail) {
      return c.json(
        { ok: false, error: "Không có khoản công nợ mở nào trong kỳ đã chọn." },
        400,
      );
    }

    const bank = getBankConfig(c.env);
    const memo =
      detail.settlement.net > 0
        ? buildTransferMemo(detail.settlement.person_name, bank)
        : null;

    return c.json(
      {
        ok: true,
        settlement: detail.settlement,
        entries: detail.entries,
        totals: detail.totals,
        periodLabel: formatPeriodLabel(detail.settlement.month),
        bank,
        memo,
        vietQrUrl:
          detail.settlement.net > 0 && bank && memo
            ? buildVietQrUrl({ bank, amount: detail.settlement.net, memo })
            : null,
      },
      201,
    );
  });

  // 9. Same-origin QR PNG proxy so the Mini App <canvas> can embed the framed VietQR PNG without CORS taint
  api.get("/qr-proxy", async (c) => {
    const bank = getBankConfig(c.env);
    if (!bank) {
      return c.json({ ok: false, error: "Bank not configured" }, 400);
    }
    const amount = Number(c.req.query("amount"));
    const memo = (c.req.query("memo") ?? buildTransferMemo("", bank)).slice(
      0,
      50,
    );
    if (!Number.isFinite(amount) || amount <= 0) {
      return c.json({ ok: false, error: "Invalid amount" }, 400);
    }

    const qrPngUrl = buildTelegramQrPhotoUrl({ bank, amount, memo });
    const upstream = await fetchImpl(qrPngUrl);
    if (!upstream.ok) {
      return c.json({ ok: false, error: "Could not fetch QR image" }, 502);
    }

    const bytes = await upstream.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") || "image/png",
        "Cache-Control": "private, max-age=300",
      },
    });
  });

  // 10. Upload canvas-rendered PNG invoice and send it to the user's Telegram chat with Pay/Void buttons
  api.post("/settlements/:id/send-image", async (c) => {
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }

    const detail = await getSettlementDetail(c.env.DB, settlementId);
    if (!detail) {
      return c.json({ ok: false, error: "Không tìm thấy phiếu đối soát" }, 404);
    }

    const formData = await c.req.formData();
    const file = formData.get("photo");
    if (!file || typeof file === "string") {
      return c.json({ ok: false, error: "Thiếu ảnh phiếu PNG" }, 400);
    }

    const chatId = c.env.ALLOWED_TELEGRAM_USER_ID?.trim();
    if (!chatId) {
      return c.json({ ok: false, error: "Missing chat ID" }, 500);
    }

    const s = detail.settlement;
    const summaryLine =
      s.net > 0
        ? `${escapeHtml(s.person_name)} chuyển bạn <b>${formatVnd(s.net)}</b>`
        : s.net < 0
          ? `Bạn cần trả <b>${escapeHtml(s.person_name)}</b> <b>${formatVnd(-s.net)}</b>`
          : `Đã cân bằng <b>0đ</b>`;

    const staticQrUrl = s.net > 0 ? getStaticQrPageUrl(c.env) : null;
    const captionLines = [
      `🧾 <b>Phiếu đối soát #${s.id}</b> — ${escapeHtml(formatPeriodLabel(s.month))}`,
      `💰 ${summaryLine}`,
    ];
    if (staticQrUrl) {
      captionLines.push(
        `💡 Muốn chuyển số tiền khác? <a href="${escapeHtml(staticQrUrl)}">Tải mã QR tĩnh tại đây</a>`,
      );
    }
    const caption = captionLines.join("\n");

    const tgForm = new FormData();
    tgForm.append("chat_id", chatId);
    tgForm.append("photo", file, `phieu-doi-soat-${s.id}.png`);
    tgForm.append("caption", caption);
    tgForm.append("parse_mode", "HTML");
    if (s.status === "issued") {
      tgForm.append(
        "reply_markup",
        JSON.stringify(buildInvoiceKeyboard(s.id)),
      );
    }

    const tgRes = await fetchImpl(
      `https://api.telegram.org/bot${c.env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      {
        method: "POST",
        body: tgForm,
      },
    );
    const tgJson = (await tgRes.json()) as {
      ok?: boolean;
      description?: string;
    };
    if (!tgRes.ok || !tgJson.ok) {
      return c.json(
        {
          ok: false,
          error: `Telegram sendPhoto lỗi: ${tgJson.description ?? tgRes.status}`,
        },
        502,
      );
    }

    return c.json({ ok: true, settlementId: s.id });
  });

  // 11. Mark settlement paid from Mini App
  api.post("/settlements/:id/pay", async (c) => {
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }
    const result = await markSettlementPaid(
      c.env.DB,
      settlementId,
      nowFn().toISOString(),
    );
    const balances = await getOpenBalances(c.env.DB);
    return c.json({ ok: result.status === "paid", result, balances });
  });

  // 12. Void settlement from Mini App
  api.post("/settlements/:id/void", async (c) => {
    const settlementId = Number(c.req.param("id"));
    if (!Number.isInteger(settlementId) || settlementId <= 0) {
      return c.json({ ok: false, error: "Invalid settlement ID" }, 400);
    }
    const res = await voidSettlement(c.env.DB, settlementId);
    const balances = await getOpenBalances(c.env.DB);
    return c.json({ ok: res.ok, detail: res.detail, balances });
  });

  return api;
}
