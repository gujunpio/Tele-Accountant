import {
  Bot,
  InlineKeyboard,
  InputFile,
  type Context,
  type Transformer,
} from "grammy";
import { parseMessageWithAi } from "../ai/parser";
import {
  createDraft,
  deleteDraft,
  findActiveDraftByType,
  flipEntries,
  getDraft,
  getEntriesByIds,
  getOpenBalances,
  getOrCreatePerson,
  getPersonById,
  getRecentEntries,
  insertEntries,
  listAliases,
  listPeople,
  restoreEntries,
  softDeleteEntries,
  updateDraft,
  updateEntry,
} from "../db/ledger";
import {
  getOpenMonthsForPerson,
  issueSettlement,
  markSettlementPaid,
  voidSettlement,
} from "../db/settlements";
import type { Env } from "../env";
import { getStaticQrPageUrl } from "../api/static-qr";
import {
  formatPeriodLabel,
  getBankConfig,
  renderInvoice,
} from "../invoice/vietqr";
import { generateLedgerCsv } from "../ledger/export";
import {
  evaluateDraftPipeline,
  looksLikeBankNotification,
  normalizeDraftItem,
} from "../ledger/split";
import type {
  DraftPayload,
  EntryKind,
  PendingDraftItem,
} from "../ledger/types";
import {
  flipKind,
  formatEntryStatementHtml,
  formatVnd,
  parseAmountInput,
  todayInVietnam,
} from "../utils/format";
import { escapeHtml } from "../utils/security";
import {
  renderClarificationCard,
  renderEditPicker,
  renderEntryEditMenu,
  renderHistory,
  renderOpenBalances,
  renderSavedCard,
  renderSettlementMonthPicker,
  renderSettlementPersonPicker,
} from "./cards";

export type BotInfo = Bot["botInfo"];

let cachedBotToken: string | undefined;
let cachedBotInfo: BotInfo | undefined;

export interface CreateCoreBotOptions {
  botInfo?: BotInfo;
  fetchImpl?: typeof fetch;
  apiTransformer?: Transformer;
  now?: () => Date;
}

const PHOTO_DRAFT_TTL_SECONDS = 600; // 10 minutes
const CARD_DRAFT_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const CLARIFY_DRAFT_TTL_SECONDS = 3600; // 1 hour

export async function createCoreBot(
  env: Env,
  options: CreateCoreBotOptions = {},
): Promise<Bot> {
  const nowFn = options.now ?? (() => new Date());

  let botInfo = options.botInfo;
  if (!botInfo && cachedBotToken === env.TELEGRAM_BOT_TOKEN && cachedBotInfo) {
    botInfo = cachedBotInfo;
  }

  const bot = new Bot(
    env.TELEGRAM_BOT_TOKEN,
    botInfo ? { botInfo } : undefined,
  );

  if (options.apiTransformer) {
    bot.api.config.use(options.apiTransformer);
  }

  if (!botInfo) {
    await bot.init();
    cachedBotToken = env.TELEGRAM_BOT_TOKEN;
    cachedBotInfo = bot.botInfo;
  }

  const allowedUserId = env.ALLOWED_TELEGRAM_USER_ID?.trim() || "";

  // ==================== SECURITY MIDDLEWARE ====================
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== "private") {
      return;
    }

    const fromId = ctx.from?.id;
    if (!fromId) {
      return;
    }

    if (!allowedUserId) {
      const text = ctx.message?.text?.trim() ?? "";
      if (text === "/myid" || text.startsWith("/myid ")) {
        await next();
        return;
      }
      await ctx.reply(
        "Bot chưa cấu hình <code>ALLOWED_TELEGRAM_USER_ID</code>.\nGõ /myid để lấy ID Telegram của bạn trước khi sử dụng.",
        { parse_mode: "HTML" },
      );
      return;
    }

    if (String(fromId) !== allowedUserId) {
      // Silently ignore other Telegram accounts.
      return;
    }

    await next();
  });

  // ==================== HELPER PIPELINE ====================

  async function processTextMessage(
    ctx: Context,
    rawText: string,
    photoFileId: string | null,
    isForwarded: boolean,
    editExistingMessage = false,
  ): Promise<void> {
    const now = nowFn();
    const today = todayInVietnam(now);

    try {
      await ctx.replyWithChatAction("typing");
    } catch {
      // Non-fatal
    }

    // Consume an active photo-alone draft if this message has no photo of its own
    let attachedPhotoId = photoFileId;
    if (!attachedPhotoId) {
      const pendingPhoto = await findActiveDraftByType(env.DB, "photo", now);
      if (pendingPhoto) {
        attachedPhotoId = pendingPhoto.payload.photo_file_id;
        await deleteDraft(env.DB, pendingPhoto.id);
      }
    }

    const [people, aliases] = await Promise.all([
      listPeople(env.DB),
      listAliases(env.DB),
    ]);

    const aiResult = await parseMessageWithAi({
      messageText: rawText,
      today,
      people,
      aliases,
      env,
      fetchImpl: options.fetchImpl,
    });

    if (!aiResult.ok || !aiResult.data) {
      const retryId = await createDraft(
        env.DB,
        {
          type: "retry",
          raw_text: rawText,
          photo_file_id: attachedPhotoId,
          source_update_id: ctx.update.update_id,
        },
        CLARIFY_DRAFT_TTL_SECONDS,
        now,
      );
      const kb = new InlineKeyboard().text("🔄 Thử lại", `rt:${retryId}`);
      const miniAppUrl = env.WORKER_URL?.trim();
      if (miniAppUrl && miniAppUrl.startsWith("https://")) {
        kb.webApp("📱 Mở Form nhập tay", miniAppUrl);
      }
      const errorText = [
        "⚠️ <b>Không thể phân tích tin nhắn lúc này.</b>",
        "Bot không tự đoán để tránh ghi sai dữ liệu. Bạn có thể bấm <b>Thử lại</b> hoặc nhập nhanh qua <b>Form Mini App</b>.",
      ].join("\n");

      if (editExistingMessage && ctx.callbackQuery) {
        await ctx.editMessageText(errorText, {
          parse_mode: "HTML",
          reply_markup: kb,
        });
      } else {
        await ctx.reply(errorText, { parse_mode: "HTML", reply_markup: kb });
      }
      return;
    }

    const validItems: PendingDraftItem[] = aiResult.data.items
      .filter((item) => item.amount !== null && item.amount > 0 && item.people.length > 0)
      .map((item) =>
        normalizeDraftItem({
          kind: item.kind ?? null,
          people: item.people,
          amount: Math.round(item.amount!),
          amount_is_total: item.amount_is_total,
          split: item.split,
          include_me: item.include_me,
          split_divisor: item.split_divisor ?? null,
          note: item.note ?? "",
          date: item.date ?? today,
        }),
      );

    if (validItems.length === 0) {
      const msg = [
        "ℹ️ Không tìm thấy khoản tiền hoặc tên người cụ thể nên chưa lưu gì.",
        "",
        "Ví dụ cách nhắn:",
        "• <code>chi hộ Minh 150k tiền cơm</code>",
        "• <code>nợ Hùng 200k vé xe</code>",
        "• <code>chia đôi 90k với Nam</code>",
      ].join("\n");
      if (editExistingMessage && ctx.callbackQuery) {
        await ctx.editMessageText(msg, { parse_mode: "HTML" });
      } else {
        await ctx.reply(msg, { parse_mode: "HTML" });
      }
      return;
    }

    const isBankNotification =
      Boolean(aiResult.data.is_bank_notification) ||
      isForwarded ||
      looksLikeBankNotification(rawText);

    await advanceClarifyOrCommit({
      ctx,
      draftId: null,
      payload: {
        type: "clarify",
        raw_text: rawText,
        photo_file_id: attachedPhotoId,
        source_update_id: ctx.update.update_id,
        is_bank_notification: isBankNotification,
        confirmed_bank: false,
        items: validItems,
      },
      people,
      aliases,
      editInPlace: editExistingMessage,
    });
  }

  async function advanceClarifyOrCommit(params: {
    ctx: Context;
    draftId: string | null;
    payload: Extract<DraftPayload, { type: "clarify" }>;
    people?: Awaited<ReturnType<typeof listPeople>>;
    aliases?: Awaited<ReturnType<typeof listAliases>>;
    editInPlace: boolean;
  }): Promise<void> {
    const now = nowFn();
    const people = params.people ?? (await listPeople(env.DB));
    const aliases = params.aliases ?? (await listAliases(env.DB));

    const evaluation = evaluateDraftPipeline({
      items: params.payload.items,
      people,
      aliases,
      photoFileId: params.payload.photo_file_id,
      sourceUpdateId: params.payload.source_update_id,
      isBankNotification: params.payload.is_bank_notification,
      confirmedBank: params.payload.confirmed_bank,
    });

    if (evaluation.status === "clarify") {
      let draftId = params.draftId;
      if (draftId) {
        await updateDraft(
          env.DB,
          draftId,
          params.payload,
          CLARIFY_DRAFT_TTL_SECONDS,
          now,
        );
      } else {
        draftId = await createDraft(
          env.DB,
          params.payload,
          CLARIFY_DRAFT_TTL_SECONDS,
          now,
        );
      }

      const rendered = renderClarificationCard(evaluation.question, draftId);
      if (params.editInPlace && params.ctx.callbackQuery) {
        await params.ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
      } else {
        await params.ctx.reply(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
      }
      return;
    }

    // All clear -> commit entries in one D1 batch!
    if (params.draftId) {
      await deleteDraft(env.DB, params.draftId);
    }

    const { entries, newPersonIds } = await insertEntries(
      env.DB,
      evaluation.entries,
      now.toISOString(),
    );

    const cardDraftId = await createDraft(
      env.DB,
      {
        type: "card",
        entry_ids: entries.map((e) => e.id),
        new_person_ids: newPersonIds,
      },
      CARD_DRAFT_TTL_SECONDS,
      now,
    );

    const rendered = renderSavedCard({
      entries,
      cardDraftId,
      newPersonIds,
    });

    if (params.editInPlace && params.ctx.callbackQuery) {
      await params.ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
    } else {
      await params.ctx.reply(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
    }
  }

  // ==================== COMMANDS (NEVER CALL AI) ====================

  bot.command("myid", async (ctx) => {
    await ctx.reply(
      `ID Telegram của bạn là: <code>${escapeHtml(String(ctx.from?.id ?? ""))}</code>`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("start", async (ctx) => {
    const miniAppUrl = env.WORKER_URL?.trim();
    const kb =
      miniAppUrl && miniAppUrl.startsWith("https://")
        ? new InlineKeyboard().webApp("📱 Mở Sổ Mini App", miniAppUrl)
        : undefined;

    await ctx.reply(
      [
        "<b>📒 Sổ Chi Hộ &amp; Công Nợ (v2)</b>",
        "",
        "Nhắn tự nhiên để ghi sổ ngay, ví dụ:",
        "• <code>chi hộ Minh 150k tiền cơm</code>",
        "• <code>nợ Hùng 200k vé xe</code>",
        "• <code>Nam trả mình 100k</code>",
        "• <code>trả hộ Nam, Lan ăn trưa 150k chia 3</code>",
        "• Hoặc gửi ảnh hoá đơn kèm chú thích",
        "",
        "<b>Lệnh nhanh:</b>",
        "• /no — Xem công nợ đang mở theo từng người",
        "• /chot — Chốt sổ &amp; tạo phiếu VietQR",
        "• /lichsu — 10 giao dịch gần nhất (sửa / hoàn tác)",
        "• /xuat — Xuất toàn bộ sổ ra file CSV (mở đẹp trong Excel)",
      ].join("\n"),
      { parse_mode: "HTML", reply_markup: kb },
    );
  });

  bot.command("no", async (ctx) => {
    const balances = await getOpenBalances(env.DB);
    await ctx.reply(renderOpenBalances(balances), { parse_mode: "HTML" });
  });

  bot.command("lichsu", async (ctx) => {
    const recent = await getRecentEntries(env.DB, 10);
    const rendered = renderHistory(recent);
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  });

  bot.command("chot", async (ctx) => {
    const balances = await getOpenBalances(env.DB);
    const rendered = renderSettlementPersonPicker(balances);
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  });

  bot.command("xuat", async (ctx) => {
    try {
      await ctx.replyWithChatAction("upload_document");
    } catch {
      // Non-fatal
    }
    const exported = await generateLedgerCsv(env.DB, nowFn());
    const bytes = new TextEncoder().encode(exported.csv);
    const caption = [
      `📤 <b>Xuất dữ liệu Sổ Chi Hộ</b>`,
      `• Tổng số giao dịch: <b>${exported.rowCount}</b> (${exported.openCount} đang mở, ${exported.closedCount} đã chốt)`,
      "<i>File chuẩn UTF-8 BOM, mở trực tiếp bằng Excel hoặc Google Sheets.</i>",
    ].join("\n");

    await ctx.replyWithDocument(new InputFile(bytes, exported.filename), {
      caption,
      parse_mode: "HTML",
    });
  });

  // ==================== PHOTO & TEXT MESSAGES ====================

  bot.on("message:photo", async (ctx) => {
    const photos = ctx.message.photo;
    const bestPhoto = photos[photos.length - 1];
    const fileId = bestPhoto?.file_id;
    if (!fileId) return;

    const now = nowFn();
    const caption = ctx.message.caption?.trim() ?? "";

    // If user previously tapped "Thêm/Đổi ảnh bill" on a specific entry, attach immediately!
    const activeAttach = await findActiveDraftByType(env.DB, "attach_photo", now);
    if (activeAttach && !caption) {
      await deleteDraft(env.DB, activeAttach.id);
      const updated = await updateEntry(env.DB, activeAttach.payload.entry_id, {
        photo_file_id: fileId,
      });
      if (!updated) {
        await ctx.reply("⚠️ Không tìm thấy giao dịch để gắn ảnh (có thể đã bị xoá).");
        return;
      }

      const cardDraftId =
        activeAttach.payload.card_draft_id ??
        (await createDraft(
          env.DB,
          { type: "card", entry_ids: [updated.id], new_person_ids: [] },
          CARD_DRAFT_TTL_SECONDS,
          now,
        ));
      const cardDraft = await getDraft(env.DB, cardDraftId, now);
      const entryIds =
        cardDraft && cardDraft.type === "card"
          ? cardDraft.entry_ids
          : [updated.id];
      const newPersonIds =
        cardDraft && cardDraft.type === "card" ? cardDraft.new_person_ids : [];
      const entries = await getEntriesByIds(env.DB, entryIds);
      const rendered = renderSavedCard({ entries, cardDraftId, newPersonIds });
      await ctx.reply(`📎 Đã gắn ảnh bill thành công!\n\n${rendered.text}`, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      return;
    }

    const isForwarded = Boolean(
      (ctx.message as { forward_origin?: unknown; forward_date?: unknown })
        .forward_origin ||
        (ctx.message as { forward_date?: unknown }).forward_date,
    );

    if (!caption) {
      const photoDraftId = await createDraft(
        env.DB,
        {
          type: "photo",
          photo_file_id: fileId,
          source_update_id: ctx.update.update_id,
        },
        PHOTO_DRAFT_TTL_SECONDS,
        now,
      );

      // Offer 1-tap buttons to attach this photo to recent entries (prioritizing ones without a photo)
      const recent = await getRecentEntries(env.DB, 6);
      const quickTargets = [
        ...recent.filter((e) => !e.photo_file_id),
        ...recent.filter((e) => Boolean(e.photo_file_id)),
      ].slice(0, 4);

      const kb = new InlineKeyboard();
      for (const e of quickTargets) {
        const noteShort = e.note ? ` (${e.note.slice(0, 14)})` : "";
        const label = `📎 ${e.person_name.slice(0, 12)} • ${formatVnd(e.amount)}${noteShort}`;
        kb.text(label, `ap:${photoDraftId}:${e.id}`).row();
      }

      const lines = [
        "📷 <b>Đã nhận ảnh hoá đơn</b> (giữ trong 10 phút).",
        "• Nhắn nội dung giao dịch để tạo khoản mới (VD: <code>chi hộ Minh 150k tiền cơm</code>)",
      ];
      if (quickTargets.length > 0) {
        lines.push("• Hoặc bấm chọn 1 khoản đã ghi bên dưới để <b>gắn ảnh bill vào sau</b>:");
      }

      await ctx.reply(lines.join("\n"), {
        parse_mode: "HTML",
        reply_markup: quickTargets.length > 0 ? kb : undefined,
      });
      return;
    }

    await processTextMessage(ctx, caption, fileId, isForwarded);
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text) return;

    // Commands never call AI.
    if (text.startsWith("/")) {
      await ctx.reply(
        "Lệnh chưa được hỗ trợ. Dùng /start, /no, /lichsu, /chot hoặc nhắn tự nhiên để ghi giao dịch.",
      );
      return;
    }

    const now = nowFn();

    // Allow cancelling an active attach_photo prompt
    const activeAttach = await findActiveDraftByType(env.DB, "attach_photo", now);
    if (
      activeAttach &&
      (text.toLowerCase() === "huỷ" || text.toLowerCase() === "huy")
    ) {
      await deleteDraft(env.DB, activeAttach.id);
      await ctx.reply("Đã huỷ thêm ảnh bill.");
      return;
    }

    // Check if user is replying to an active edit prompt (no AI call!)
    const activeEdit = await findActiveDraftByType(env.DB, "edit_input", now);
    if (activeEdit) {
      await handleEditInputReply(ctx, activeEdit.id, activeEdit.payload, text);
      return;
    }

    const isForwarded = Boolean(
      (ctx.message as { forward_origin?: unknown; forward_date?: unknown })
        .forward_origin ||
        (ctx.message as { forward_date?: unknown }).forward_date,
    );

    await processTextMessage(ctx, text, null, isForwarded);
  });

  async function handleEditInputReply(
    ctx: Context,
    editDraftId: string,
    editDraft: Extract<DraftPayload, { type: "edit_input" }>,
    inputText: string,
  ): Promise<void> {
    if (inputText.toLowerCase() === "huỷ" || inputText.toLowerCase() === "huy") {
      await deleteDraft(env.DB, editDraftId);
      await ctx.reply("Đã huỷ chỉnh sửa.");
      return;
    }

    let updated = null;
    if (editDraft.field === "amount") {
      const amount = parseAmountInput(inputText);
      if (!amount) {
        await ctx.reply(
          "⚠️ Số tiền không hợp lệ. Nhập lại ví dụ <code>75k</code>, <code>150000</code>, <code>1tr2</code> (hoặc nhắn <code>huỷ</code>).",
          { parse_mode: "HTML" },
        );
        return;
      }
      updated = await updateEntry(env.DB, editDraft.entry_id, { amount });
    } else if (editDraft.field === "note") {
      const note = inputText === "-" ? "" : inputText;
      updated = await updateEntry(env.DB, editDraft.entry_id, { note });
    } else if (editDraft.field === "person") {
      const { person } = await getOrCreatePerson(env.DB, inputText);
      updated = await updateEntry(env.DB, editDraft.entry_id, {
        person_id: person.id,
      });
    }

    await deleteDraft(env.DB, editDraftId);

    if (!updated) {
      await ctx.reply("⚠️ Không tìm thấy giao dịch để cập nhật (có thể đã bị xoá).");
      return;
    }

    const cardDraftId =
      editDraft.card_draft_id ??
      (await createDraft(
        env.DB,
        { type: "card", entry_ids: [updated.id], new_person_ids: [] },
        CARD_DRAFT_TTL_SECONDS,
        nowFn(),
      ));

    const cardDraft = await getDraft(env.DB, cardDraftId, nowFn());
    const entryIds =
      cardDraft && cardDraft.type === "card"
        ? cardDraft.entry_ids
        : [updated.id];
    const newPersonIds =
      cardDraft && cardDraft.type === "card" ? cardDraft.new_person_ids : [];
    const entries = await getEntriesByIds(env.DB, entryIds);

    const rendered = renderSavedCard({
      entries,
      cardDraftId,
      newPersonIds,
    });
    await ctx.reply(rendered.text, {
      parse_mode: "HTML",
      reply_markup: rendered.reply_markup,
    });
  }

  // ==================== CALLBACK QUERIES (SHORT IDS ONLY, NEVER CALL AI EXCEPT RETRY) ====================

  bot.on("callback_query:data", async (ctx) => {
    const data = ctx.callbackQuery.data;
    const parts = data.split(":");
    const action = parts[0];
    const now = nowFn();

    // 1. Undo card batch: u:<cardDraftId>
    if (action === "u" && parts[1]) {
      const draft = await getDraft(env.DB, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      await softDeleteEntries(env.DB, draft.entry_ids, now.toISOString());
      const entries = await getEntriesByIds(env.DB, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
        undone: true,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã hoàn tác." });
      return;
    }

    // 2. Restore card batch: r:<cardDraftId>
    if (action === "r" && parts[1]) {
      const draft = await getDraft(env.DB, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      await restoreEntries(env.DB, draft.entry_ids);
      const entries = await getEntriesByIds(env.DB, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
        undone: false,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã khôi phục." });
      return;
    }

    // 3. Flip direction on card batch: f:<cardDraftId>
    if (action === "f" && parts[1]) {
      const draft = await getDraft(env.DB, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await flipEntries(env.DB, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã đảo chiều." });
      return;
    }

    // 4. Open edit picker for card: e:<cardDraftId>
    if (action === "e" && parts[1]) {
      const draft = await getDraft(env.DB, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await getEntriesByIds(env.DB, draft.entry_ids);
      const rendered = renderEditPicker(entries, parts[1]);
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 5. Back to card: b:<cardDraftId>
    if (action === "b" && parts[1]) {
      const draft = await getDraft(env.DB, parts[1], now);
      if (!draft || draft.type !== "card") {
        await ctx.answerCallbackQuery({ text: "Thẻ này đã hết hạn." });
        return;
      }
      const entries = await getEntriesByIds(env.DB, draft.entry_ids);
      const rendered = renderSavedCard({
        entries,
        cardDraftId: parts[1],
        newPersonIds: draft.new_person_ids,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 6. Open edit menu for a specific entry: ei:<entryId>:<cardDraftId|0>
    if (action === "ei" && parts[1]) {
      const entryId = Number(parts[1]);
      const cardDraftId = parts[2] && parts[2] !== "0" ? parts[2] : null;
      const rows = await getEntriesByIds(env.DB, [entryId]);
      const entry = rows[0];
      if (!entry || entry.deleted_at) {
        await ctx.answerCallbackQuery({ text: "Khoản này không còn tồn tại." });
        return;
      }
      const rendered = renderEntryEditMenu(entry, cardDraftId);
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery();
      return;
    }

    // 7. Edit field action: ef:<entryId>:<amt|note|per|flip|photo>:<cardDraftId|0>
    if (action === "ef" && parts[1] && parts[2]) {
      const entryId = Number(parts[1]);
      const field = parts[2];
      const cardDraftId = parts[3] && parts[3] !== "0" ? parts[3] : null;

      if (field === "photo") {
        const rows = await getEntriesByIds(env.DB, [entryId]);
        const entry = rows[0];
        if (!entry || entry.deleted_at) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
          return;
        }
        await createDraft(
          env.DB,
          {
            type: "attach_photo",
            entry_id: entryId,
            card_draft_id: cardDraftId,
          },
          PHOTO_DRAFT_TTL_SECONDS,
          now,
        );
        await ctx.answerCallbackQuery();
        await ctx.reply(
          `📷 Hãy gửi <b>ảnh bill</b> cho khoản ${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)} (hoặc nhắn <code>huỷ</code>):`,
          { parse_mode: "HTML" },
        );
        return;
      }

      if (field === "flip") {
        const flipped = await flipEntries(env.DB, [entryId]);
        const entry = flipped[0];
        if (!entry) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
          return;
        }
        const rendered = renderEntryEditMenu(entry, cardDraftId);
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery({ text: "Đã đảo chiều." });
        return;
      }

      const fieldMap: Record<string, "amount" | "note" | "person"> = {
        amt: "amount",
        note: "note",
        per: "person",
      };
      const mapped = fieldMap[field];
      if (!mapped) {
        await ctx.answerCallbackQuery();
        return;
      }

      await createDraft(
        env.DB,
        {
          type: "edit_input",
          entry_id: entryId,
          card_draft_id: cardDraftId,
          field: mapped,
        },
        300,
        now,
      );

      const promptByField: Record<"amount" | "note" | "person", string> = {
        amount:
          "💰 Nhập <b>số tiền mới</b> (VD: <code>75k</code>, <code>150000</code>, <code>1tr2</code>) hoặc nhắn <code>huỷ</code>:",
        note: "📝 Nhập <b>ghi chú mới</b> (nhắn <code>-</code> để xoá ghi chú, hoặc <code>huỷ</code>):",
        person: "👤 Nhập <b>tên người mới</b> (hoặc nhắn <code>huỷ</code>):",
      };

      await ctx.answerCallbackQuery();
      await ctx.reply(promptByField[mapped], { parse_mode: "HTML" });
      return;
    }

    // 8. Soft delete single entry from history/edit: hd:<entryId>:<cardDraftId|0>
    if (action === "hd" && parts[1]) {
      const entryId = Number(parts[1]);
      await softDeleteEntries(env.DB, [entryId], now.toISOString());
      const rows = await getEntriesByIds(env.DB, [entryId]);
      const entry = rows[0];
      const kb = new InlineKeyboard().text("♻️ Khôi phục", `hr:${entryId}`);
      const label = entry
        ? `<s>${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)}</s>`
        : `#${entryId}`;
      await ctx.editMessageText(`🗑️ <b>Đã xoá giao dịch</b>\n\n• ${label}`, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
      await ctx.answerCallbackQuery({ text: "Đã xoá." });
      return;
    }

    // 9. Restore single entry: hr:<entryId>
    if (action === "hr" && parts[1]) {
      const entryId = Number(parts[1]);
      await restoreEntries(env.DB, [entryId]);
      const rows = await getEntriesByIds(env.DB, [entryId]);
      const entry = rows[0];
      if (!entry) {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch." });
        return;
      }
      const cardDraftId = await createDraft(
        env.DB,
        { type: "card", entry_ids: [entry.id], new_person_ids: [] },
        CARD_DRAFT_TTL_SECONDS,
        now,
      );
      const rendered = renderSavedCard({
        entries: [entry],
        cardDraftId,
      });
      await ctx.editMessageText(rendered.text, {
        parse_mode: "HTML",
        reply_markup: rendered.reply_markup,
      });
      await ctx.answerCallbackQuery({ text: "Đã khôi phục." });
      return;
    }

    // 10. Clarification responses: c:<draftId>:<subaction>:<value>
    if (action === "c" && parts[1] && parts[2]) {
      const draftId = parts[1];
      const sub = parts[2];
      const val = parts[3];

      const draft = await getDraft(env.DB, draftId, now);
      if (!draft || draft.type !== "clarify") {
        await ctx.answerCallbackQuery({ text: "Yêu cầu này đã hết hạn." });
        return;
      }

      if (sub === "x") {
        await deleteDraft(env.DB, draftId);
        await ctx.editMessageText("❌ Đã huỷ, không lưu giao dịch nào.");
        await ctx.answerCallbackQuery({ text: "Đã huỷ." });
        return;
      }

      const [people, aliases] = await Promise.all([
        listPeople(env.DB),
        listAliases(env.DB),
      ]);

      const currentEval = evaluateDraftPipeline({
        items: draft.items,
        people,
        aliases,
        photoFileId: draft.photo_file_id,
        sourceUpdateId: draft.source_update_id,
        isBankNotification: draft.is_bank_notification,
        confirmedBank: draft.confirmed_bank,
      });

      if (currentEval.status === "clarify") {
        const q = currentEval.question;

        if (sub === "k" && q.kind === "pick_direction" && val) {
          const validKinds: EntryKind[] = [
            "lend",
            "borrow",
            "payment_in",
            "payment_out",
          ];
          if (validKinds.includes(val as EntryKind)) {
            draft.items[q.itemIndex]!.kind = val as EntryKind;
          }
        } else if (sub === "s" && q.kind === "pick_split_include_me") {
          draft.items[q.itemIndex]!.include_me = val === "1";
        } else if (sub === "p" && q.kind === "pick_similar_person" && val) {
          const chosenId = Number(val);
          const chosenPerson = people.find((p) => p.id === chosenId);
          if (chosenPerson) {
            const item = draft.items[q.itemIndex]!;
            item.resolved_people = item.resolved_people ?? [];
            item.resolved_people[q.personIndex] = {
              input_name: q.inputName,
              person_id: chosenPerson.id,
              display_name: chosenPerson.name,
              save_alias: true,
            };
          }
        } else if (sub === "pn" && q.kind === "pick_similar_person") {
          const item = draft.items[q.itemIndex]!;
          item.resolved_people = item.resolved_people ?? [];
          item.resolved_people[q.personIndex] = {
            input_name: q.inputName,
            person_id: null,
            display_name: q.inputName,
            force_new: true,
          };
        } else if (sub === "b" && q.kind === "confirm_bank") {
          if (val === "flip") {
            for (const item of draft.items) {
              if (item.kind) {
                item.kind = flipKind(item.kind);
              }
            }
          }
          draft.confirmed_bank = true;
        }
      }

      await ctx.answerCallbackQuery();
      await advanceClarifyOrCommit({
        ctx,
        draftId,
        payload: draft,
        people,
        aliases,
        editInPlace: true,
      });
      return;
    }

    // 11. Retry failed AI parse: rt:<draftId>
    if (action === "rt" && parts[1]) {
      const draftId = parts[1];
      const draft = await getDraft(env.DB, draftId, now);
      if (!draft || draft.type !== "retry") {
        await ctx.answerCallbackQuery({ text: "Yêu cầu thử lại đã hết hạn." });
        return;
      }
      await deleteDraft(env.DB, draftId);
      await ctx.answerCallbackQuery({ text: "Đang thử lại..." });
      await processTextMessage(
        ctx,
        draft.raw_text,
        draft.photo_file_id,
        false,
        true,
      );
      return;
    }

    // 12. Settlement picker & issuance: st:list | st:p:<personId> | st:m:<personId>:<all|YYYY-MM>
    if (action === "st" && parts[1]) {
      const sub = parts[1];
      if (sub === "list") {
        const balances = await getOpenBalances(env.DB);
        const rendered = renderSettlementPersonPicker(balances);
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "p" && parts[2]) {
        const personId = Number(parts[2]);
        const person = await getPersonById(env.DB, personId);
        if (!person) {
          await ctx.answerCallbackQuery({ text: "Không tìm thấy người này." });
          return;
        }
        const months = await getOpenMonthsForPerson(env.DB, personId);
        const rendered = renderSettlementMonthPicker({
          personId: person.id,
          personName: person.name,
          months,
        });
        await ctx.editMessageText(rendered.text, {
          parse_mode: "HTML",
          reply_markup: rendered.reply_markup,
        });
        await ctx.answerCallbackQuery();
        return;
      }

      if (sub === "m" && parts[2] && parts[3]) {
        const personId = Number(parts[2]);
        const month = parts[3] === "all" ? null : parts[3];
        const detail = await issueSettlement(
          env.DB,
          personId,
          month,
          now.toISOString(),
        );
        if (!detail) {
          await ctx.answerCallbackQuery({
            text: "Không có khoản mở nào trong kỳ này.",
          });
          return;
        }

        const bank = getBankConfig(env);
        const invoice = renderInvoice(detail, bank, getStaticQrPageUrl(env));

        await ctx.answerCallbackQuery({
          text: `Đã tạo phiếu #${detail.settlement.id}`,
        });

        try {
          await ctx.editMessageText(
            `🧾 Đã xuất <b>Phiếu đối soát #${detail.settlement.id}</b> cho <b>${escapeHtml(detail.settlement.person_name)}</b> (${escapeHtml(formatPeriodLabel(detail.settlement.month))}).`,
            { parse_mode: "HTML" },
          );
        } catch {
          // Ignore if triggered from a photo message or unchanged text
        }

        if (invoice.telegramQrPhotoUrl) {
          if (invoice.splitRequired) {
            await ctx.reply(invoice.fullTextHtml, { parse_mode: "HTML" });
            await ctx.replyWithPhoto(invoice.telegramQrPhotoUrl, {
              caption: invoice.shortCaptionHtml,
              parse_mode: "HTML",
              reply_markup: invoice.reply_markup,
            });
          } else {
            await ctx.replyWithPhoto(invoice.telegramQrPhotoUrl, {
              caption: invoice.fullTextHtml,
              parse_mode: "HTML",
              reply_markup: invoice.reply_markup,
            });
          }
        } else {
          await ctx.reply(invoice.fullTextHtml, {
            parse_mode: "HTML",
            reply_markup: invoice.reply_markup,
          });
        }
        return;
      }
    }

    // 13. Mark settlement paid: sp:<settlementId>
    if (action === "sp" && parts[1]) {
      const settlementId = Number(parts[1]);
      const result = await markSettlementPaid(
        env.DB,
        settlementId,
        now.toISOString(),
      );

      if (result.status === "not_found") {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy phiếu này." });
        return;
      }

      if (result.status === "already_paid") {
        await ctx.answerCallbackQuery({
          text: "Phiếu này đã được đánh dấu thanh toán trước đó.",
        });
        return;
      }

      if (result.status === "already_void") {
        await ctx.answerCallbackQuery({ text: "Phiếu này đã bị huỷ trước đó." });
        return;
      }

      const s = result.detail.settlement;
      const isPhotoMsg = Boolean(
        (ctx.callbackQuery.message as { photo?: unknown[] } | undefined)?.photo
          ?.length,
      );

      if (result.status === "voided_stale") {
        const monthToken = s.month ?? "all";
        const kb = new InlineKeyboard().text(
          "🔄 Xuất lại phiếu mới",
          `st:m:${s.person_id}:${monthToken}`,
        );
        const text = [
          `⚠️ <b>Phiếu #${s.id} đã tự động huỷ</b>`,
          escapeHtml(result.reason),
          "Hãy bấm nút bên dưới để tạo lại phiếu đối soát mới nhất.",
        ].join("\n");

        if (isPhotoMsg) {
          await ctx.editMessageCaption({
            caption: text,
            parse_mode: "HTML",
            reply_markup: kb,
          });
        } else {
          await ctx.editMessageText(text, {
            parse_mode: "HTML",
            reply_markup: kb,
          });
        }
        await ctx.answerCallbackQuery({
          text: "Phiếu đã lỗi thời và được huỷ tự động.",
        });
        return;
      }

      const paidSummary = [
        `✅ <b>ĐÃ THANH TOÁN — Phiếu #${s.id}</b>`,
        `👤 ${escapeHtml(s.person_name)} • ${escapeHtml(formatPeriodLabel(s.month))}`,
        `💰 Số tiền chốt: <b>${s.net >= 0 ? formatVnd(s.net) : `Bạn trả ${formatVnd(-s.net)}`}</b> (${result.detail.entries.length} khoản đã đóng)`,
      ].join("\n");

      if (isPhotoMsg) {
        await ctx.editMessageCaption({
          caption: paidSummary,
          parse_mode: "HTML",
        });
      } else {
        await ctx.editMessageText(paidSummary, { parse_mode: "HTML" });
      }
      await ctx.answerCallbackQuery({ text: "Đã chốt thanh toán thành công!" });
      return;
    }

    // 14. Void settlement: sv:<settlementId>
    if (action === "sv" && parts[1]) {
      const settlementId = Number(parts[1]);
      const { ok, detail } = await voidSettlement(env.DB, settlementId);
      if (!ok || !detail) {
        await ctx.answerCallbackQuery({
          text: "Phiếu này không thể huỷ (đã thanh toán hoặc đã huỷ).",
        });
        return;
      }
      const s = detail.settlement;
      const isPhotoMsg = Boolean(
        (ctx.callbackQuery.message as { photo?: unknown[] } | undefined)?.photo
          ?.length,
      );
      const voidText = [
        `❌ <b>ĐÃ HUỶ PHIẾU #${s.id}</b>`,
        `👤 ${escapeHtml(s.person_name)} — các giao dịch vẫn giữ trạng thái đang mở.`,
      ].join("\n");

      if (isPhotoMsg) {
        await ctx.editMessageCaption({
          caption: voidText,
          parse_mode: "HTML",
        });
      } else {
        await ctx.editMessageText(voidText, { parse_mode: "HTML" });
      }
      await ctx.answerCallbackQuery({ text: "Đã huỷ phiếu." });
      return;
    }

    // 15. View attached bill photo: ep:<entryId>
    if (action === "ep" && parts[1]) {
      const entryId = Number(parts[1]);
      const rows = await getEntriesByIds(env.DB, [entryId]);
      const entry = rows[0];
      if (!entry || entry.deleted_at || !entry.photo_file_id) {
        await ctx.answerCallbackQuery({ text: "Khoản này chưa có ảnh bill." });
        return;
      }
      const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
      await ctx.answerCallbackQuery();
      await ctx.replyWithPhoto(entry.photo_file_id, {
        caption: `📎 <b>Ảnh bill</b> • ${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)}${notePart}`,
        parse_mode: "HTML",
      });
      return;
    }

    // 16. Quick-attach a sent photo draft to an existing entry: ap:<photoDraftId>:<entryId>
    if (action === "ap" && parts[1] && parts[2]) {
      const photoDraftId = parts[1];
      const entryId = Number(parts[2]);
      const draft = await getDraft(env.DB, photoDraftId, now);
      if (!draft || draft.type !== "photo") {
        await ctx.answerCallbackQuery({ text: "Ảnh tạm đã hết hạn, hãy gửi lại ảnh." });
        return;
      }
      const updated = await updateEntry(env.DB, entryId, {
        photo_file_id: draft.photo_file_id,
      });
      if (!updated) {
        await ctx.answerCallbackQuery({ text: "Không tìm thấy giao dịch này." });
        return;
      }
      await deleteDraft(env.DB, photoDraftId);
      const notePart = updated.note ? ` — ${escapeHtml(updated.note)}` : "";
      await ctx.editMessageText(
        `✅ Đã gắn ảnh bill vào khoản:\n• ${formatEntryStatementHtml(updated.person_name, updated.kind, updated.amount)}${notePart} 📎`,
        { parse_mode: "HTML" },
      );
      await ctx.answerCallbackQuery({ text: "Đã gắn ảnh bill!" });
      return;
    }

    await ctx.answerCallbackQuery();
  });

  bot.catch((err) => {
    console.error("Core bot error:", err.error);
  });

  return bot;
}
