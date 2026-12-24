import { Hono } from "hono";
import type { Update } from "grammy/types";
import { runSpikeAi } from "./ai/spike";
import { createMiniAppRouter } from "./api/miniapp";
import { createStaticQrRouter } from "./api/static-qr";
import { createCoreBot, type CreateCoreBotOptions } from "./bot/core-bot";
import { createDraft } from "./db/ledger";
import { markUpdateProcessed, pingD1 } from "./db/updates";
import type { Env } from "./env";
import { sendWeeklyBackup } from "./ledger/export";
import { verifyWebhookSecret } from "./utils/security";

export interface AppOptions {
  botOptions?: CreateCoreBotOptions;
  fetchImpl?: typeof fetch;
  /**
   * When true (used in unit tests), await webhook processing inline instead of
   * detaching via ExecutionContext.waitUntil.
   */
  awaitWebhookProcessing?: boolean;
}

export function createApp(options: AppOptions = {}) {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/health", async (c) => {
    const cf = (c.req.raw as Request & { cf?: { colo?: string } }).cf;
    try {
      const d1 = await pingD1(c.env.DB);
      return c.json({
        ok: true,
        phase: 4,
        colo: cf?.colo ?? "local",
        d1,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          phase: 4,
          colo: cf?.colo ?? "local",
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  });

  app.route(
    "/api/app",
    createMiniAppRouter({
      fetchImpl: options.fetchImpl,
      now: options.botOptions?.now,
    }),
  );

  app.route(
    "/qr",
    createStaticQrRouter({
      fetchImpl: options.fetchImpl,
    }),
  );

  app.post("/webhook", async (c) => {
    const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (!verifyWebhookSecret(secretHeader, c.env.TELEGRAM_WEBHOOK_SECRET)) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    let update: Update;
    try {
      update = await c.req.json<Update>();
    } catch {
      return c.json({ ok: false, error: "Invalid JSON payload" }, 400);
    }

    if (typeof update?.update_id !== "number") {
      return c.json({ ok: false, error: "Missing update_id" }, 400);
    }

    const isNew = await markUpdateProcessed(c.env.DB, update.update_id);
    if (!isNew) {
      return c.json({ ok: true, duplicate: true }, 200);
    }

    const processPromise = (async () => {
      try {
        const bot = await createCoreBot(c.env, {
          ...options.botOptions,
          fetchImpl: options.fetchImpl ?? options.botOptions?.fetchImpl,
        });
        await bot.handleUpdate(update);
      } catch (err) {
        console.error("Failed to process Telegram update:", err);
        await sendFallbackErrorIfAllowed(c.env, update, options.botOptions);
      }
    })();

    if (options.awaitWebhookProcessing) {
      await processPromise;
    } else {
      c.executionCtx.waitUntil(processPromise);
    }

    return c.json({ ok: true }, 200);
  });

  app.post("/api/spike/gemini-check", async (c) => {
    const startedAt = Date.now();
    const secretHeader = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (!verifyWebhookSecret(secretHeader, c.env.TELEGRAM_WEBHOOK_SECRET)) {
      return c.json({ ok: false, error: "Unauthorized" }, 401);
    }

    const allowFallback = c.req.query("fallback") === "1";
    let prompt = "chi hộ Minh 150k tiền cơm";
    try {
      const body = await c.req.json<{ text?: string }>();
      if (typeof body?.text === "string" && body.text.trim()) {
        prompt = body.text.trim();
      }
    } catch {
      // Optional body
    }

    const cf = (c.req.raw as Request & { cf?: { colo?: string } }).cf;
    const d1 = await pingD1(c.env.DB);
    const ai = await runSpikeAi(prompt, c.env, {
      allowFallback,
      fetchImpl: options.fetchImpl,
    });
    const totalMs = Date.now() - startedAt;

    return c.json(
      {
        ok: d1.ok && ai.ok,
        colo: cf?.colo ?? "local",
        d1Ms: d1.latencyMs,
        processedCount: d1.processedCount,
        provider: ai.provider,
        model: ai.model,
        fallbackUsed: ai.fallbackUsed,
        locationBlocked: ai.locationBlocked,
        httpStatus: ai.httpStatus,
        aiMs: ai.latencyMs,
        totalMs,
        output: ai.data ?? null,
        error: ai.error ?? null,
      },
      ai.ok ? 200 : 502,
    );
  });

  return app;
}

async function sendFallbackErrorIfAllowed(
  env: Env,
  update: Update,
  botOptions?: CreateCoreBotOptions,
): Promise<void> {
  const msg = update.message;
  if (!msg || msg.chat.type !== "private") return;
  const allowedId = env.ALLOWED_TELEGRAM_USER_ID?.trim();
  if (!allowedId || String(msg.from?.id ?? "") !== allowedId) return;

  const rawText = msg.text?.trim() || msg.caption?.trim() || "";
  if (!rawText || rawText.startsWith("/")) return;

  try {
    const retryId = await createDraft(env.DB, {
      type: "retry",
      raw_text: rawText,
      photo_file_id: msg.photo?.[msg.photo.length - 1]?.file_id ?? null,
      source_update_id: update.update_id,
    });
    const bot = await createCoreBot(env, botOptions);
    await bot.api.sendMessage(
      msg.chat.id,
      "⚠️ Đã xảy ra lỗi khi xử lý tin nhắn. Bạn bấm <b>Thử lại</b> bên dưới nhé.",
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [[{ text: "🔄 Thử lại", callback_data: `rt:${retryId}` }]],
        },
      },
    );
  } catch (innerErr) {
    console.error("Failed to send fallback error message:", innerErr);
  }
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      sendWeeklyBackup(env).then((res) => {
        if (!res.ok) {
          console.error("Weekly backup failed:", res.error);
        }
      }),
    );
  },
};
