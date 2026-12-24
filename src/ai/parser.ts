import { z } from "zod";
import {
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_OPENROUTER_MODEL,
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

export type ParsedItem = z.infer<typeof ParsedItemSchema>;
export type ParsedMessage = z.infer<typeof ParsedMessageSchema>;

export interface ParseAiResult {
  ok: boolean;
  provider: "openrouter";
  model: string;
  latencyMs: number;
  data?: ParsedMessage;
  error?: string;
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

function normalizeParsedJson(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.items)) {
    obj.items = obj.items.map((item) => {
      if (!item || typeof item !== "object") return item;
      const it = { ...(item as Record<string, unknown>) };
      if (typeof it.amount === "string") {
        const num = Number(it.amount.replace(/[.,\s]/g, ""));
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
      return it;
    });
  }
  return obj;
}

export async function parseMessageWithAi(params: {
  messageText: string;
  today: string;
  people: Person[];
  aliases: Alias[];
  env: Env;
  fetchImpl?: typeof fetch;
}): Promise<ParseAiResult> {
  const startedAt = Date.now();
  const fetchImpl = params.fetchImpl ?? fetch;
  const parsedTimeout = Number(params.env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_AI_TIMEOUT_MS;
  const model = params.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
  const apiKey = params.env.OPENROUTER_API_KEY?.trim();

  if (!apiKey) {
    return {
      ok: false,
      provider: "openrouter",
      model,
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

  try {
    const res = await fetchWithTimeout(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: prompt }],
        }),
      },
      timeoutMs,
      fetchImpl,
    );

    const rawBody = await res.text();
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        ok: false,
        provider: "openrouter",
        model,
        latencyMs,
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
        provider: "openrouter",
        model,
        latencyMs,
        error: "OpenRouter returned an empty response.",
      };
    }

    const parsed = ParsedMessageSchema.safeParse(
      normalizeParsedJson(extractJsonText(text)),
    );
    if (!parsed.success) {
      return {
        ok: false,
        provider: "openrouter",
        model,
        latencyMs,
        error: `OpenRouter schema error: ${parsed.error.message}`,
      };
    }

    return {
      ok: true,
      provider: "openrouter",
      model,
      latencyMs,
      data: parsed.data,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      provider: "openrouter",
      model,
      latencyMs,
      error: isAbort
        ? `OpenRouter request timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  }
}
