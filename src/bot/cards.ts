import { InlineKeyboard } from "grammy";
import type { ClarificationNeeded } from "../ledger/split";
import type { EntryRow, PersonBalance } from "../ledger/types";
import {
  formatBalanceHtml,
  formatDateShort,
  formatEntryStatementHtml,
  formatVnd,
} from "../utils/format";
import { escapeHtml } from "../utils/security";

export interface RenderedMessage {
  text: string;
  reply_markup?: InlineKeyboard;
}

export function renderSavedCard(params: {
  entries: EntryRow[];
  cardDraftId: string;
  newPersonIds?: number[];
  undone?: boolean;
}): RenderedMessage {
  const newSet = new Set(params.newPersonIds ?? []);
  const activeEntries = params.entries.filter((e) => e.deleted_at === null);
  const isUndone = params.undone || activeEntries.length === 0;

  const header = isUndone
    ? "🗑️ <b>Đã hoàn tác giao dịch</b>"
    : params.entries.length > 1
      ? `✅ <b>Đã lưu ${params.entries.length} khoản</b>`
      : "✅ <b>Đã lưu giao dịch</b>";

  const lines = [header, ""];

  for (const entry of params.entries) {
    const stmt = formatEntryStatementHtml(
      entry.person_name,
      entry.kind,
      entry.amount,
      newSet.has(entry.person_id),
    );
    const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
    const datePart = ` <i>(${formatDateShort(entry.entry_date)})</i>`;
    const photoPart = entry.photo_file_id ? " 📎" : "";
    const line = `• ${stmt}${notePart}${datePart}${photoPart}`;
    lines.push(isUndone || entry.deleted_at ? `<s>${line}</s>` : line);
  }

  const kb = new InlineKeyboard();
  if (isUndone) {
    kb.text("♻️ Khôi phục", `r:${params.cardDraftId}`);
  } else {
    kb.text("↩️ Hoàn tác", `u:${params.cardDraftId}`)
      .text("✏️ Sửa", `e:${params.cardDraftId}`)
      .text("🔄 Đảo chiều", `f:${params.cardDraftId}`);
  }

  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderEditPicker(
  entries: EntryRow[],
  cardDraftId: string,
): RenderedMessage {
  const active = entries.filter((e) => e.deleted_at === null);
  if (active.length === 1) {
    return renderEntryEditMenu(active[0]!, cardDraftId);
  }

  const lines = ["✏️ <b>Chọn khoản muốn sửa:</b>", ""];
  const kb = new InlineKeyboard();

  for (let i = 0; i < active.length; i++) {
    const entry = active[i]!;
    const stmt = formatEntryStatementHtml(
      entry.person_name,
      entry.kind,
      entry.amount,
    );
    const notePart = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
    lines.push(`${i + 1}. ${stmt}${notePart}`);
    kb.text(
      `#${i + 1} ${entry.person_name.slice(0, 14)} • ${formatVnd(entry.amount)}`,
      `ei:${entry.id}:${cardDraftId}`,
    ).row();
  }

  kb.text("⬅️ Quay lại", `b:${cardDraftId}`);
  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderEntryEditMenu(
  entry: EntryRow,
  cardDraftId: string | null,
): RenderedMessage {
  const backToken = cardDraftId ?? "0";
  const lines = [
    "✏️ <b>Chỉnh sửa giao dịch</b>",
    "",
    `• ${formatEntryStatementHtml(entry.person_name, entry.kind, entry.amount)}`,
    `• Ghi chú: ${entry.note ? escapeHtml(entry.note) : "<i>(trống)</i>"}`,
    `• Ngày: ${formatDateShort(entry.entry_date)}`,
    `• Ảnh bill: ${entry.photo_file_id ? "📎 Đã đính kèm" : "<i>chưa có</i>"}`,
  ];

  const kb = new InlineKeyboard()
    .text("💰 Sửa số tiền", `ef:${entry.id}:amt:${backToken}`)
    .text("📝 Sửa ghi chú", `ef:${entry.id}:note:${backToken}`)
    .row()
    .text("👤 Đổi người", `ef:${entry.id}:per:${backToken}`)
    .text("🔄 Đảo chiều", `ef:${entry.id}:flip:${backToken}`)
    .row();

  if (entry.photo_file_id) {
    kb.text("🖼️ Xem ảnh bill", `ep:${entry.id}`)
      .text("📷 Đổi ảnh bill", `ef:${entry.id}:photo:${backToken}`)
      .row();
  } else {
    kb.text("📷 Thêm ảnh bill", `ef:${entry.id}:photo:${backToken}`).row();
  }

  kb.text("🗑️ Xoá khoản này", `hd:${entry.id}:${backToken}`);

  if (cardDraftId) {
    kb.text("⬅️ Quay lại", `b:${cardDraftId}`);
  }

  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderClarificationCard(
  question: ClarificationNeeded,
  draftId: string,
): RenderedMessage {
  const kb = new InlineKeyboard();

  switch (question.kind) {
    case "pick_direction": {
      const names = escapeHtml(question.item.people.join(", ") || "?");
      const money = formatVnd(question.item.amount);
      const note = question.item.note
        ? ` — ${escapeHtml(question.item.note)}`
        : "";
      const text = [
        "❓ <b>Chiều giao dịch chưa rõ</b>",
        "",
        `Khoản <b>${money}</b> với <b>${names}</b>${note} là loại nào?`,
        "<i>(Chưa lưu — chọn bên dưới để tiếp tục)</i>",
      ].join("\n");

      kb.text("📤 Mình chi hộ (họ nợ mình)", `c:${draftId}:k:lend`)
        .row()
        .text("📥 Mình nợ họ", `c:${draftId}:k:borrow`)
        .row()
        .text("💰 Họ trả tiền mình", `c:${draftId}:k:payment_in`)
        .row()
        .text("💸 Mình trả tiền họ", `c:${draftId}:k:payment_out`)
        .row()
        .text("❌ Huỷ", `c:${draftId}:x`);

      return { text, reply_markup: kb };
    }

    case "pick_split_include_me": {
      const names = escapeHtml(question.item.people.join(", "));
      const total = formatVnd(question.item.amount);
      const note = question.item.note
        ? ` (${escapeHtml(question.item.note)})`
        : "";
      const text = [
        "❓ <b>Chia tiền có tính phần của bạn không?</b>",
        "",
        `Tổng <b>${total}</b>${note} cho <b>${names}</b>:`,
        `• Có tính bạn (chia ${question.divisorWithMe}): mỗi người <b>${formatVnd(question.amountWithMe)}</b>`,
        question.divisorWithoutMe === 1
          ? `• Không chia: ${names} chịu cả <b>${formatVnd(question.amountWithoutMe)}</b>`
          : `• Chỉ chia ${question.divisorWithoutMe} người kia: mỗi người <b>${formatVnd(question.amountWithoutMe)}</b>`,
        "",
        "<i>(Chưa lưu — chọn bên dưới)</i>",
      ].join("\n");

      kb.text(
        `👥 Có tính mình (${formatVnd(question.amountWithMe)}/người)`,
        `c:${draftId}:s:1`,
      )
        .row()
        .text(
          question.divisorWithoutMe === 1
            ? `👤 Không chia (${formatVnd(question.amountWithoutMe)})`
            : `👥 Chỉ ${question.divisorWithoutMe} người (${formatVnd(question.amountWithoutMe)}/người)`,
          `c:${draftId}:s:0`,
        )
        .row()
        .text("❌ Huỷ", `c:${draftId}:x`);

      return { text, reply_markup: kb };
    }

    case "pick_similar_person": {
      const safeInput = escapeHtml(question.inputName);
      const text = [
        "❓ <b>Xác nhận tên người</b>",
        "",
        `Bạn nhắn <b>${safeInput}</b> — có phải một trong những người đã có trong sổ không?`,
        "<i>(Nếu chọn người đã có, bot sẽ tự nhớ biệt danh này cho lần sau)</i>",
      ].join("\n");

      for (const candidate of question.candidates) {
        kb.text(`✅ ${candidate.name}`, `c:${draftId}:p:${candidate.id}`).row();
      }
      kb.text(`➕ Tạo mới "${question.inputName.slice(0, 20)}"`, `c:${draftId}:pn`)
        .row()
        .text("❌ Huỷ", `c:${draftId}:x`);

      return { text, reply_markup: kb };
    }

    case "confirm_bank": {
      const lines = [
        "🏦 <b>Xác nhận giao dịch từ tin nhắn ngân hàng</b>",
        "",
      ];
      for (const entry of question.previewEntries) {
        const stmt = formatEntryStatementHtml(
          entry.person_name,
          entry.kind,
          entry.amount,
          entry.person_id === null,
        );
        const note = entry.note ? ` — ${escapeHtml(entry.note)}` : "";
        lines.push(`• ${stmt}${note}`);
      }
      lines.push("", "<i>(Chưa lưu — bấm xác nhận bên dưới)</i>");

      kb.text("✅ Xác nhận lưu", `c:${draftId}:b:ok`)
        .text("🔄 Đảo chiều & lưu", `c:${draftId}:b:flip`)
        .row()
        .text("❌ Huỷ", `c:${draftId}:x`);

      return { text: lines.join("\n"), reply_markup: kb };
    }
  }
}

export function renderOpenBalances(balances: PersonBalance[]): string {
  const nonZero = balances.filter((b) => b.net !== 0);
  if (nonZero.length === 0) {
    return "📗 <b>Công nợ hiện tại</b>\n\nHiện không có khoản công nợ mở nào (tất cả đã cân bằng 0đ).";
  }

  let totalReceivable = 0;
  let totalPayable = 0;

  const lines = ["📒 <b>Công nợ đang mở</b>", ""];
  for (const b of nonZero) {
    if (b.net > 0) totalReceivable += b.net;
    if (b.net < 0) totalPayable += -b.net;
    const icon = b.net > 0 ? "🟢" : "🔴";
    lines.push(
      `${icon} ${formatBalanceHtml(b.person_name, b.net)} <i>(${b.open_count} khoản)</i>`,
    );
  }

  const netAll = totalReceivable - totalPayable;
  lines.push("");
  lines.push(`• Người khác nợ bạn: <b>${formatVnd(totalReceivable)}</b>`);
  lines.push(`• Bạn nợ người khác: <b>${formatVnd(totalPayable)}</b>`);
  lines.push(
    `• Cấn trừ ròng: <b>${netAll >= 0 ? "+" : "-"}${formatVnd(Math.abs(netAll))}</b>`,
  );

  return lines.join("\n");
}

export function renderHistory(entries: EntryRow[]): RenderedMessage {
  if (entries.length === 0) {
    return {
      text: "🕒 <b>Lịch sử gần đây</b>\n\nChưa có giao dịch nào trong sổ.",
    };
  }

  const lines = [`🕒 <b>${entries.length} giao dịch gần nhất</b>`, ""];
  const kb = new InlineKeyboard();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const stmt = formatEntryStatementHtml(e.person_name, e.kind, e.amount);
    const note = e.note ? ` — ${escapeHtml(e.note)}` : "";
    const photoBadge = e.photo_file_id ? " 📎" : "";
    const status = e.settlement_id ? " [đã chốt]" : "";
    lines.push(
      `${i + 1}. <code>${formatDateShort(e.entry_date)}</code> ${stmt}${note}${photoBadge}${status}`,
    );

    if (!e.settlement_id) {
      kb.text(`✏️ #${i + 1} ${e.person_name.slice(0, 10)}`, `ei:${e.id}:0`)
        .text(`🗑️ Xoá #${i + 1}`, `hd:${e.id}:0`)
        .row();
    }
  }

  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderSettlementPersonPicker(
  balances: PersonBalance[],
): RenderedMessage {
  if (balances.length === 0) {
    return {
      text: "🧾 <b>Chốt sổ</b>\n\nHiện không có khoản công nợ nào đang mở để chốt.",
    };
  }

  const lines = ["🧾 <b>Chốt sổ — Chọn người cần xuất phiếu</b>", ""];
  const kb = new InlineKeyboard();

  for (const b of balances) {
    const icon = b.net > 0 ? "🟢" : b.net < 0 ? "🔴" : "⚖️";
    const netText =
      b.net > 0
        ? `+${formatVnd(b.net)}`
        : b.net < 0
          ? `-${formatVnd(-b.net)}`
          : "0đ";
    lines.push(
      `${icon} ${formatBalanceHtml(b.person_name, b.net)} <i>(${b.open_count} khoản)</i>`,
    );
    kb.text(`${b.person_name.slice(0, 18)} (${netText})`, `st:p:${b.person_id}`).row();
  }

  return { text: lines.join("\n"), reply_markup: kb };
}

export function renderSettlementMonthPicker(params: {
  personId: number;
  personName: string;
  months: Array<{ month: string; count: number; net: number }>;
}): RenderedMessage {
  const safeName = escapeHtml(params.personName);
  if (params.months.length === 0) {
    return {
      text: `🧾 <b>${safeName}</b> hiện không còn khoản nào đang mở.`,
    };
  }

  const lines = [
    `🧾 <b>Chốt sổ cho ${safeName}</b>`,
    "",
    "Chọn kỳ muốn gộp vào phiếu đối soát:",
  ];
  const kb = new InlineKeyboard()
    .text("📋 Tất cả khoản đang mở", `st:m:${params.personId}:all`)
    .row();

  for (const m of params.months) {
    const [y, mm] = m.month.split("-");
    const sign = m.net > 0 ? "+" : m.net < 0 ? "-" : "";
    const label = `📅 Tháng ${mm}/${y} (${m.count} khoản • ${sign}${formatVnd(Math.abs(m.net))})`;
    kb.text(label, `st:m:${params.personId}:${m.month}`).row();
  }

  kb.text("⬅️ Chọn người khác", "st:list");
  return { text: lines.join("\n"), reply_markup: kb };
}
