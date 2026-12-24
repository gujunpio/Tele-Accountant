import { z } from "zod";
import type { UserRole } from "../db/users";
import {
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_OPENROUTER_FALLBACK_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_OPENROUTER_VISION_MODEL,
  type Env,
} from "../env";
import type { Alias, Person } from "../ledger/types";

export const ParsedItemSchema = z.object({
  kind: z
    .enum(["lend", "borrow", "payment_in", "payment_out"])
    .nullable()
    .default(null),
  people: z.array(z.string().trim().min(1)).default([]),
  amount: z.number().finite().positive().nullable().default(null),
  amount_is_total: z.boolean().default(true),
  split: z.enum(["none", "equal"]).default("none"),
  include_me: z.boolean().nullable().default(null),
  split_divisor: z.number().int().min(2).nullable().optional().default(null),
  note: z.string().default(""),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional()
    .default(null),
});

export const ParsedMessageSchema = z.object({
  items: z.array(ParsedItemSchema).default([]),
  unclear: z.string().nullable().default(null),
  is_bank_notification: z.boolean().optional().default(false),
});

export const ParsedBillOcrSchema = z.object({
  is_receipt_or_transfer: z.boolean().default(true),
  amount: z.number().finite().positive().nullable().default(null),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional()
    .default(null),
  note: z.string().default(""),
  kind: z
    .enum(["lend", "borrow", "payment_in", "payment_out"])
    .nullable()
    .default(null),
  people: z.array(z.string().trim().min(1)).default([]),
  amount_is_total: z.boolean().default(true),
  split: z.enum(["none", "equal"]).default("none"),
  include_me: z.boolean().nullable().default(null),
  split_divisor: z.number().int().min(2).nullable().optional().default(null),
  is_bank_notification: z.boolean().optional().default(false),
  summary: z.string().default(""),
});

export type ParsedItem = z.infer<typeof ParsedItemSchema>;
export type ParsedMessage = z.infer<typeof ParsedMessageSchema>;
export type ParsedBillOcr = z.infer<typeof ParsedBillOcrSchema>;

export interface ParseAiResult {
  ok: boolean;
  provider: "openrouter";
  model: string;
  latencyMs: number;
  data?: ParsedMessage;
  error?: string;
}

export interface ParseBillOcrResult {
  ok: boolean;
  provider: "openrouter";
  model: string;
  latencyMs: number;
  data?: ParsedBillOcr;
  error?: string;
}

/**
 * Pick the right OpenRouter API key:
 * - Members ("user") use OPENROUTER_TEAM_API_KEY when configured (falls back to OPENROUTER_API_KEY).
 * - Admin ("admin" or unspecified) uses OPENROUTER_API_KEY.
 */
export function resolveOpenRouterApiKey(
  env: Env,
  userRole: UserRole = "admin",
): string {
  if (userRole === "user" && env.OPENROUTER_TEAM_API_KEY?.trim()) {
    return env.OPENROUTER_TEAM_API_KEY.trim();
  }
  return env.OPENROUTER_API_KEY?.trim() ?? "";
}

export function buildKnownPeopleSummary(
  people: Person[],
  aliases: Alias[],
): string {
  if (people.length === 0) return "(chưa có ai trong sổ)";
  const aliasMap = new Map<number, string[]>();
  for (const a of aliases) {
    const list = aliasMap.get(a.person_id) ?? [];
    list.push(a.alias_norm);
    aliasMap.set(a.person_id, list);
  }
  return people
    .slice(0, 80)
    .map((p) => {
      const als = aliasMap.get(p.id);
      return als && als.length > 0 ? `${p.name} (${als.join(", ")})` : p.name;
    })
    .join("; ");
}

export function buildParserPrompt(params: {
  messageText: string;
  today: string;
  people: Person[];
  aliases: Alias[];
}): string {
  const known = buildKnownPeopleSummary(params.people, params.aliases);

  return [
    "You extract personal debt and shared-expense entries from a Vietnamese Telegram message.",
    "Return ONLY valid JSON matching the schema. Do NOT explain or wrap in markdown.",
    "",
    `Today (Asia/Ho_Chi_Minh): ${params.today}`,
    `Known people (with aliases): ${known}`,
    "",
    "Rules:",
    "1. kind:",
    '   - "lend": I paid for them / they owe me ("chi hộ", "trả hộ", "ứng cho", "mua giúp", "X nợ mình", "chia đôi/chia đều ... với X" when I paid).',
    '   - "borrow": I owe them ("nợ X", "mình nợ X", "vay X", "X trả hộ mình", "X ứng cho mình").',
    '   - "payment_in": They paid me back ("X trả mình", "X ck trả", "nhận tiền từ X", bank credit "+... from X").',
    '   - "payment_out": I paid them back ("mình trả X", "ck trả X", "trả nợ X", bank debit "-... to X").',
    "   - null: if direction is genuinely unclear (e.g. 'Minh 100k ăn trưa' without who paid or who owes). NEVER guess.",
    "2. amount: exact integer VND BEFORE any division! Never divide amounts yourself.",
    "   Examples: 150k -> 150000, 1tr2 -> 1200000, 1.5tr -> 1500000, 90 nghìn -> 90000.",
    "   If a message has NO monetary amount, return items: [].",
    "3. Splitting (code does all division, not you):",
    '   - If message says "chia", "chia đôi", "chia đều", "chia 3", "share": set split="equal", amount=<TOTAL amount>, amount_is_total=true.',
    '   - For "chia đôi 90k với Nam": people=["Nam"], amount=90000, split="equal", include_me=true, split_divisor=2, kind="lend".',
    '   - For "trả hộ Nam, Lan ăn trưa 150k chia 3": people=["Nam","Lan"], amount=150000, split="equal", include_me=true, split_divisor=3, kind="lend".',
    '   - If message says "chia đều" or lists multiple people with a total without saying whether the user is included (e.g. "chi hộ Nam, Lan 150k chia đều"): set include_me=null, split="equal", split_divisor=null.',
    '   - If message says "mỗi người 50k": set split="none", amount=50000, amount_is_total=false.',
    '   - Single person, no split: set split="none", amount_is_total=true, include_me=null.',
    "4. people: keep the person's name as written (or matching a known person's exact spelling if identical modulo accents/case). Never include 'mình', 'tôi', 'em' (the user).",
    "5. Multiple lines or multiple distinct transactions -> multiple objects in items[].",
    "6. date: YYYY-MM-DD (default today if unspecified; resolve 'hôm qua', 'hôm kia', '20/12' relative to today).",
    "7. note: concise Vietnamese description of the expense/payment (no person names or amounts unless meaningful).",
    "8. is_bank_notification: true if the text looks like a bank SMS/app balance alert (VCB, MB, TCB, BIDV, SD TK, GD:, +xxx VND, etc.), else false.",
    "9. unclear: null if parsed normally, or a short Vietnamese reason if something is ambiguous.",
    "",
    "JSON output format:",
    '{"items":[{"kind":"lend|borrow|payment_in|payment_out|null","people":["Nam"],"amount":150000,"amount_is_total":true,"split":"none|equal","include_me":null,"split_divisor":null,"note":"ăn trưa","date":"2026-12-23"}],"unclear":null,"is_bank_notification":false}',
    "",
    `Message:\n${params.messageText}`,
  ].join("\n");
}

export function buildBillOcrPrompt(params: {
  caption: string;
  today: string;
  people: Person[];
  aliases: Alias[];
}): string {
  const known = buildKnownPeopleSummary(params.people, params.aliases);

  return [
    "You perform OCR and structured extraction on a Vietnamese receipt, invoice, or bank transfer screenshot.",
    "Combine BOTH the image and the user's optional caption below. Return ONLY valid JSON. Do NOT wrap in markdown.",
    "",
    `Today (Asia/Ho_Chi_Minh): ${params.today}`,
    `Known people (with aliases): ${known}`,
    `User caption: ${params.caption ? params.caption : "(không có chú thích)"}`,
    "",
    "Rules:",
    "1. is_receipt_or_transfer: true if the image contains a receipt, bill, invoice, or bank/e-wallet transfer with a monetary amount; false if it is unrelated or completely unreadable.",
    "2. amount: final TOTAL payable / transferred amount as exact integer VND (e.g. '185.000đ' -> 185000, '1,250,000 VND' -> 1250000). Ignore subtotals, change, or unit prices when a final total exists. If caption overrides amount, prefer caption. Null if no amount is visible.",
    "3. date: transaction/receipt date in YYYY-MM-DD if clearly printed on the receipt/transfer (or specified in caption); null if unreadable.",
    "4. note: concise Vietnamese description of the actual goods/service — e.g. merchant/restaurant name or item summary (like 'Highlands Coffee', 'Ăn trưa Phở 24', 'GrabCar'). For bank QR transfer screenshots where the memo is only generic ('chuyen tien', 'chuyen tien QR', 'thanh toan QR', or just the bank name like 'TPBank'/'VCB') and no caption explains what was bought, set note='' (empty string) so the bot asks the user for the real description.",
    "5. kind: 'lend' | 'borrow' | 'payment_in' | 'payment_out' | null. Infer from caption if given. For an outgoing bank transfer screenshot ('Chuyển thành công', 'Chuyển nhanh 247') WITHOUT a caption, ALWAYS set kind=null (never guess 'payment_in' or 'lend' — it could be paying a shop on behalf of someone or paying back debt). Only set 'payment_in' if the image explicitly shows INCOMING money received ('Nhận tiền', '+xxx VND').",
    "6. people: names of people involved from the caption, OR a bank transfer counterparty ONLY IF their name clearly matches one of the Known people listed above. Do NOT put random shop/merchant recipient names (like 'PHAM THI DUYEN' on a QR payment) into people[] when not in Known people and not in caption — return [] so the bot asks the user who it is for.",
    "7. Splitting: follow the same rules as text parsing if the caption mentions 'chia đôi', 'chia đều', 'chia 3', etc.",
    "8. is_bank_notification: true if the image is a bank/e-wallet transfer screenshot.",
    "9. summary: 1 short Vietnamese sentence summarizing what was read from the image (e.g. 'Hóa đơn Highlands Coffee ngày 24/12 tổng 185.000đ').",
    "",
    "JSON output format:",
    '{"is_receipt_or_transfer":true,"amount":185000,"date":"2026-12-24","note":"Highlands Coffee","kind":null,"people":[],"amount_is_total":true,"split":"none","include_me":null,"split_divisor":null,"is_bank_notification":false,"summary":"Hóa đơn Highlands Coffee ngày 24/12 tổng 185.000đ"}',
  ].join("\n");
}

function extractJsonText(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON from AI output.");
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeScalarFields(it: Record<string, unknown>): Record<string, unknown> {
  if (typeof it.amount === "string") {
    const num = Number(it.amount.replace(/[.,\s₫đVNDvnd]/g, ""));
    it.amount = Number.isFinite(num) && num > 0 ? Math.round(num) : null;
  } else if (typeof it.amount === "number") {
    it.amount = it.amount > 0 ? Math.round(it.amount) : null;
  }
  if (it.kind === "" || it.kind === "null" || it.kind === "unknown") {
    it.kind = null;
  }
  if (it.date === "" || it.date === "null") {
    it.date = null;
  }
  if (Array.isArray(it.people)) {
    it.people = it.people
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter((p) => p.length > 0);
  }
  return it;
}

function normalizeParsedJson(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.items)) {
    obj.items = obj.items.map((item) => {
      if (!item || typeof item !== "object") return item;
      return normalizeScalarFields({ ...(item as Record<string, unknown>) });
    });
  }
  return obj;
}

function normalizeOcrJson(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  return normalizeScalarFields({ ...(raw as Record<string, unknown>) });
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

/**
 * Download a Telegram photo by file_id and return a base64 data URL suitable for Vision AI.
 */
export async function downloadTelegramPhotoAsDataUrl(params: {
  botToken: string;
  fileId: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: true; dataUrl: string } | { ok: false; error: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;

  try {
    const metaRes = await fetchWithTimeout(
      `https://api.telegram.org/bot${params.botToken}/getFile?file_id=${encodeURIComponent(params.fileId)}`,
      { method: "GET" },
      timeoutMs,
      fetchImpl,
    );
    const metaJson = (await metaRes.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: { file_path?: string; file_size?: number };
      description?: string;
    };
    const filePath = metaJson.result?.file_path;
    if (!metaRes.ok || !metaJson.ok || !filePath) {
      return {
        ok: false,
        error: `getFile failed: ${metaJson.description ?? metaRes.status}`,
      };
    }

    const fileRes = await fetchWithTimeout(
      `https://api.telegram.org/file/bot${params.botToken}/${filePath}`,
      { method: "GET" },
      timeoutMs,
      fetchImpl,
    );
    if (!fileRes.ok) {
      return { ok: false, error: `Download photo HTTP ${fileRes.status}` };
    }

    const buf = await fileRes.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0 || bytes.byteLength > 6 * 1024 * 1024) {
      return {
        ok: false,
        error: `Unsupported photo size: ${bytes.byteLength} bytes`,
      };
    }

    const lower = filePath.toLowerCase();
    const mime = lower.endsWith(".png")
      ? "image/png"
      : lower.endsWith(".webp")
        ? "image/webp"
        : "image/jpeg";
    return { ok: true, dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}` };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function callOpenRouterRaw(params: {
  apiKey: string;
  model: string;
  messages: unknown[];
  timeoutMs: number;
  fetchImpl: typeof fetch;
}): Promise<
  | { ok: true; text: string; status: number }
  | { ok: false; error: string; status: number; retryable: boolean }
> {
  try {
    const res = await fetchWithTimeout(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model: params.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: params.messages,
        }),
      },
      params.timeoutMs,
      params.fetchImpl,
    );

    const rawBody = await res.text();
    if (!res.ok) {
      const retryable =
        res.status === 400 ||
        res.status === 403 ||
        res.status === 404 ||
        res.status === 429 ||
        res.status >= 500;
      return {
        ok: false,
        status: res.status,
        retryable,
        error: `OpenRouter HTTP ${res.status}: ${rawBody.slice(0, 250)}`,
      };
    }

    const body = JSON.parse(rawBody) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = body.choices?.[0]?.message?.content?.trim();
    if (!text) {
      return {
        ok: false,
        status: res.status,
        retryable: true,
        error: "OpenRouter returned an empty response.",
      };
    }
    return { ok: true, text, status: res.status };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: 0,
      retryable: true,
      error: isAbort
        ? `OpenRouter request timed out after ${params.timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  }
}

export async function parseMessageWithAi(params: {
  messageText: string;
  today: string;
  people: Person[];
  aliases: Alias[];
  env: Env;
  userRole?: UserRole;
  fetchImpl?: typeof fetch;
}): Promise<ParseAiResult> {
  const startedAt = Date.now();
  const fetchImpl = params.fetchImpl ?? fetch;
  const parsedTimeout = Number(params.env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_AI_TIMEOUT_MS;
  const primaryModel =
    params.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
  const fallbackModel =
    params.env.OPENROUTER_FALLBACK_MODEL?.trim() ||
    DEFAULT_OPENROUTER_FALLBACK_MODEL;
  const apiKey = resolveOpenRouterApiKey(params.env, params.userRole ?? "admin");

  if (!apiKey) {
    return {
      ok: false,
      provider: "openrouter",
      model: primaryModel,
      latencyMs: 0,
      error: "OPENROUTER_API_KEY is not configured.",
    };
  }

  const prompt = buildParserPrompt({
    messageText: params.messageText,
    today: params.today,
    people: params.people,
    aliases: params.aliases,
  });
  const messages = [{ role: "user", content: prompt }];

  const modelsToTry =
    fallbackModel && fallbackModel !== primaryModel
      ? [primaryModel, fallbackModel]
      : [primaryModel];

  let lastError = "Unknown OpenRouter error";
  let usedModel = primaryModel;

  for (let i = 0; i < modelsToTry.length; i++) {
    usedModel = modelsToTry[i]!;
    const call = await callOpenRouterRaw({
      apiKey,
      model: usedModel,
      messages,
      timeoutMs,
      fetchImpl,
    });

    if (!call.ok) {
      lastError = call.error;
      if (call.retryable && i + 1 < modelsToTry.length) {
        continue;
      }
      return {
        ok: false,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        error: lastError,
      };
    }

    try {
      const parsed = ParsedMessageSchema.safeParse(
        normalizeParsedJson(extractJsonText(call.text)),
      );
      if (!parsed.success) {
        lastError = `OpenRouter schema error: ${parsed.error.message}`;
        return {
          ok: false,
          provider: "openrouter",
          model: usedModel,
          latencyMs: Date.now() - startedAt,
          error: lastError,
        };
      }
      return {
        ok: true,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        data: parsed.data,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        error: lastError,
      };
    }
  }

  return {
    ok: false,
    provider: "openrouter",
    model: usedModel,
    latencyMs: Date.now() - startedAt,
    error: lastError,
  };
}

export async function parseBillImageWithAi(params: {
  imageDataUrl: string;
  caption: string;
  today: string;
  people: Person[];
  aliases: Alias[];
  env: Env;
  userRole?: UserRole;
  fetchImpl?: typeof fetch;
}): Promise<ParseBillOcrResult> {
  const startedAt = Date.now();
  const fetchImpl = params.fetchImpl ?? fetch;
  const parsedTimeout = Number(params.env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? Math.max(parsedTimeout, 12000)
      : 15000;
  const primaryModel =
    params.env.OPENROUTER_VISION_MODEL?.trim() ||
    DEFAULT_OPENROUTER_VISION_MODEL;
  const fallbackModel =
    params.env.OPENROUTER_FALLBACK_MODEL?.trim() ||
    DEFAULT_OPENROUTER_FALLBACK_MODEL;
  const apiKey = resolveOpenRouterApiKey(params.env, params.userRole ?? "admin");

  if (!apiKey) {
    return {
      ok: false,
      provider: "openrouter",
      model: primaryModel,
      latencyMs: 0,
      error: "OPENROUTER_API_KEY is not configured.",
    };
  }

  const prompt = buildBillOcrPrompt({
    caption: params.caption,
    today: params.today,
    people: params.people,
    aliases: params.aliases,
  });

  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: params.imageDataUrl } },
      ],
    },
  ];

  const modelsToTry =
    fallbackModel && fallbackModel !== primaryModel
      ? [primaryModel, fallbackModel]
      : [primaryModel];

  let lastError = "Unknown Vision OCR error";
  let usedModel = primaryModel;

  for (let i = 0; i < modelsToTry.length; i++) {
    usedModel = modelsToTry[i]!;
    const call = await callOpenRouterRaw({
      apiKey,
      model: usedModel,
      messages,
      timeoutMs,
      fetchImpl,
    });

    if (!call.ok) {
      lastError = call.error;
      if (call.retryable && i + 1 < modelsToTry.length) {
        continue;
      }
      return {
        ok: false,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        error: lastError,
      };
    }

    try {
      const parsed = ParsedBillOcrSchema.safeParse(
        normalizeOcrJson(extractJsonText(call.text)),
      );
      if (!parsed.success) {
        lastError = `Vision OCR schema error: ${parsed.error.message}`;
        return {
          ok: false,
          provider: "openrouter",
          model: usedModel,
          latencyMs: Date.now() - startedAt,
          error: lastError,
        };
      }
      return {
        ok: true,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        data: parsed.data,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        provider: "openrouter",
        model: usedModel,
        latencyMs: Date.now() - startedAt,
        error: lastError,
      };
    }
  }

  return {
    ok: false,
    provider: "openrouter",
    model: usedModel,
    latencyMs: Date.now() - startedAt,
    error: lastError,
  };
}
