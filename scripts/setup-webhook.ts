import { loadDevVars, requireEnv } from "./env-loader";

interface TelegramApiResponse<T = unknown> {
  ok: boolean;
  result?: T;
  description?: string;
}

async function main(): Promise<void> {
  loadDevVars();

  const botToken = requireEnv("TELEGRAM_BOT_TOKEN");
  const webhookSecret = requireEnv("TELEGRAM_WEBHOOK_SECRET");
  const workerUrl = requireEnv("WORKER_URL").replace(/\/+$/, "");
  const webhookUrl = `${workerUrl}/webhook`;

  console.log(`Registering Telegram webhook -> ${webhookUrl}`);

  const setRes = await fetch(
    `https://api.telegram.org/bot${botToken}/setWebhook`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: webhookSecret,
        allowed_updates: ["message", "callback_query"],
      }),
    },
  );

  const setJson = (await setRes.json()) as TelegramApiResponse<boolean>;
  if (!setRes.ok || !setJson.ok) {
    throw new Error(
      `setWebhook failed (${setRes.status}): ${setJson.description ?? JSON.stringify(setJson)}`,
    );
  }

  console.log("setWebhook succeeded.");

  const commands = [
    { command: "no", description: "Xem công nợ đang mở theo từng người" },
    { command: "chot", description: "Chốt sổ & tạo phiếu đối soát VietQR" },
    { command: "lichsu", description: "10 giao dịch gần nhất (sửa / hoàn tác)" },
    { command: "xuat", description: "Xuất toàn bộ sổ ra file CSV" },
    { command: "start", description: "Hướng dẫn nhanh & mở Mini App" },
  ];

  const cmdRes = await fetch(
    `https://api.telegram.org/bot${botToken}/setMyCommands`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands }),
    },
  );
  const cmdJson = (await cmdRes.json()) as TelegramApiResponse<boolean>;
  if (!cmdRes.ok || !cmdJson.ok) {
    console.warn("setMyCommands warning:", cmdJson.description);
  } else {
    console.log("setMyCommands succeeded.");
  }

  const menuRes = await fetch(
    `https://api.telegram.org/bot${botToken}/setChatMenuButton`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        menu_button: {
          type: "web_app",
          text: "Mở Sổ",
          web_app: { url: workerUrl },
        },
      }),
    },
  );
  const menuJson = (await menuRes.json()) as TelegramApiResponse<boolean>;
  if (!menuRes.ok || !menuJson.ok) {
    console.warn("setChatMenuButton warning:", menuJson.description);
  } else {
    console.log(`setChatMenuButton succeeded -> ${workerUrl}`);
  }

  const infoRes = await fetch(
    `https://api.telegram.org/bot${botToken}/getWebhookInfo`,
  );
  const infoJson = (await infoRes.json()) as TelegramApiResponse<
    Record<string, unknown>
  >;

  console.log("Current webhook info:");
  console.log(JSON.stringify(infoJson.result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
