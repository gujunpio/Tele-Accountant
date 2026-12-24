export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ALLOWED_TELEGRAM_USER_ID?: string;
  GEMINI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENROUTER_MODEL?: string;
  AI_PRIMARY_PROVIDER?: string;
  AI_TIMEOUT_MS?: string;
  BANK_ID?: string;
  BANK_ACCOUNT_NO?: string;
  BANK_ACCOUNT_NAME?: string;
  STATIC_QR_FILE_ID?: string;
  WORKER_URL?: string;
}

export const DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
export const DEFAULT_AI_TIMEOUT_MS = 8000;
