export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  /** Primary admin Telegram User ID (also seeds the initial active owner account). */
  ALLOWED_TELEGRAM_USER_ID?: string;
  /** Admin OpenRouter API key (also fallback if OPENROUTER_TEAM_API_KEY is unset). */
  OPENROUTER_API_KEY?: string;
  /** Separate OpenRouter API key for team members / customers. */
  OPENROUTER_TEAM_API_KEY?: string;
  OPENROUTER_MODEL?: string;
  OPENROUTER_VISION_MODEL?: string;
  OPENROUTER_FALLBACK_MODEL?: string;
  AI_TIMEOUT_MS?: string;
  /** Default admin bank & static QR secrets (migrated into users table on first boot). */
  BANK_ID?: string;
  BANK_ACCOUNT_NO?: string;
  BANK_ACCOUNT_NAME?: string;
  STATIC_QR_FILE_ID?: string;
  WORKER_URL?: string;
}

export const DEFAULT_OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
export const DEFAULT_OPENROUTER_VISION_MODEL = "google/gemini-2.5-flash-lite";
export const DEFAULT_OPENROUTER_FALLBACK_MODEL = "qwen/qwen3-vl-30b-a3b-instruct";
export const DEFAULT_AI_TIMEOUT_MS = 12000;
/** 0 = unlimited (spending cap is managed directly on the OpenRouter API key). */
export const DEFAULT_DAILY_AI_LIMIT = 0;
export const DEFAULT_SUBSCRIPTION_FEE_VND = 19000;
export const DEFAULT_SUBSCRIPTION_DAYS = 30;
