import { Hono } from "hono";
import type { Update } from "grammy/types";
import { createMiniAppRouter } from "./api/miniapp";
import { createStaticQrRouter } from "./api/static-qr";
import { createCoreBot, type CreateCoreBotOptions } from "./bot/core-bot";
import { createDraft } from "./db/ledger";
import { markUpdateProcessed, pingD1 } from "./db/updates";
import { getUserById } from "./db/users";
import type { Env } from "./env";
import { sendWeeklyBackup } from "./ledger/export";
import { sendDailyRenewalReminders } from "./ledger/subscription";
import { verifyWebhookSecret } from "./utils/security";

export interface AppOptions {
  botOptions?: CreateCoreBotOptions;
  fetchImpl?: typeof fetch;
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
        phase: 6,
        colo: cf?.colo ?? "local",
        d1,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          phase: 6,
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
        await sendFallbackErrorIfActive(c.env, update, options.botOptions);
      }
    })();

    if (options.awaitWebhookProcessing) {
      await processPromise;
    } else {
      c.executionCtx.waitUntil(processPromise);
    }

    return c.json({ ok: true }, 200);
  });

  return app;
}

async function sendFallbackErrorIfActive(
  env: Env,
  update: Update,
  botOptions?: CreateCoreBotOptions,
): Promise<void> {
  const msg = update.message;
  if (!msg || msg.chat.type !== "private" || !msg.from?.id) return;

  const user = await getUserById(env.DB, msg.from.id);
  if (!user || user.status !== "active") return;

  const rawText = msg.text?.trim() || msg.caption?.trim() || "";
  if (!rawText || rawText.startsWith("/")) return;

  try {
    const retryId = await createDraft(env.DB, user.telegram_user_id, {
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
          inline_keyboard: [
            [{ text: "🔄 Thử lại", callback_data: `rt:${retryId}` }],
          ],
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
      (async () => {
        const now = new Date();
        // 1. Daily renewal reminder check (08:00 Asia/Ho_Chi_Minh)
        try {
          await sendDailyRenewalReminders(env, { now });
        } catch (err) {
          console.error("Daily renewal reminders failed:", err);
        }

        // 2. Weekly CSV backup on Mondays (Vietnam time = UTC + 7h)
        const vnDate = new Date(now.getTime() + 7 * 60 * 60 * 1000);
        if (vnDate.getUTCDay() === 1) {
          const res = await sendWeeklyBackup(env, { now });
          if (!res.ok) {
            console.error("Weekly backup failed:", res.error);
          }
        }
      })(),
    );
  },
};
