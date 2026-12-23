import { Bot, type Transformer } from "grammy";
import { runSpikeAi } from "../ai/spike";
import { pingD1 } from "../db/updates";
import type { Env } from "../env";
import { escapeHtml } from "../utils/security";

export type BotInfo = Bot["botInfo"];

let cachedBotToken: string | undefined;
let cachedBotInfo: BotInfo | undefined;

export interface CreateSpikeBotOptions {
  botInfo?: BotInfo;
  startedAt?: number;
  fetchImpl?: typeof fetch;
  apiTransformer?: Transformer;
}

export async function createSpikeBot(
  env: Env,
  options: CreateSpikeBotOptions = {},
): Promise<Bot> {
  let botInfo = options.botInfo;
  if (!botInfo && cachedBotToken === env.TELEGRAM_BOT_TOKEN && cachedBotInfo) {
    botInfo = cachedBotInfo;
  }

  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, botInfo ? { botInfo } : undefined);

  if (options.apiTransformer) {
    bot.api.config.use(options.apiTransformer);
  }

  if (!botInfo) {
    await bot.init();
    cachedBotToken = env.TELEGRAM_BOT_TOKEN;
    cachedBotInfo = bot.botInfo;
  }

  const allowedUserId = env.ALLOWED_TELEGRAM_USER_ID?.trim() || "";

  // Enforce private chats only and single-owner authorization.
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

  bot.command("myid", async (ctx) => {
    const userId = ctx.from?.id;
    await ctx.reply(
      `ID Telegram của bạn là: <code>${escapeHtml(String(userId ?? ""))}</code>`,
      { parse_mode: "HTML" },
    );
  });

  bot.command("start", async (ctx) => {
    await ctx.reply(
      [
        "<b>Sổ Chi Hộ v2 — Giai đoạn 0 (Spike)</b>",
        "",
        "Bot thử nghiệm đang chạy trên Cloudflare Workers + D1 + Gemini.",
        "Hãy nhắn bất kỳ nội dung nào để kiểm tra kết nối và đo độ trễ phản hồi.",
        "• Gõ /myid để xem ID Telegram của bạn.",
      ].join("\n"),
      { parse_mode: "HTML" },
    );
  });

  bot.on("message:text", async (ctx) => {
    const requestStart = options.startedAt ?? Date.now();
    const text = ctx.message.text.trim();

    // Commands never call AI.
    if (text.startsWith("/")) {
      await ctx.reply(
        "Lệnh này chưa hỗ trợ ở Giai đoạn 0 (Spike). Dùng /start, /myid hoặc nhắn tin thường để kiểm tra.",
      );
      return;
    }

    try {
      await ctx.replyWithChatAction("typing");
    } catch {
      // Non-fatal: continue even if typing indicator fails.
    }

    const [d1Result, aiResult] = await Promise.all([
      pingD1(env.DB),
      runSpikeAi(text, env, {
        allowFallback: true,
        fetchImpl: options.fetchImpl,
      }),
    ]);

    const totalMs = Date.now() - requestStart;

    const lines: string[] = [
      "<b>Kiểm tra kết nối (Phase 0 Spike)</b>",
      `• <b>Tin nhắn:</b> ${escapeHtml(text)}`,
      `• <b>D1:</b> OK (${d1Result.processedCount} update đã nhận, ${d1Result.latencyMs} ms)`,
    ];

    if (aiResult.ok && aiResult.data) {
      const providerLabel = aiResult.fallbackUsed
        ? `${aiResult.provider} (dự phòng)`
        : aiResult.provider;
      lines.push(
        `• <b>AI (${escapeHtml(providerLabel)} / ${escapeHtml(aiResult.model)}):</b> ${escapeHtml(aiResult.data.reply)} (số từ: ${aiResult.data.word_count}, ${aiResult.latencyMs} ms)`,
      );
    } else {
      const locationNote = aiResult.locationBlocked
        ? " [Bị chặn vùng địa lý: User location is not supported]"
        : "";
      lines.push(
        `• <b>AI lỗi (${escapeHtml(aiResult.provider)}):</b> ${escapeHtml(aiResult.error ?? "Không rõ lỗi")}${locationNote} (${aiResult.latencyMs} ms)`,
      );
    }

    lines.push(`• <b>Tổng thời gian xử lý:</b> ${totalMs} ms`);

    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  bot.catch((err) => {
    console.error("Bot error:", err.error);
  });

  return bot;
}
