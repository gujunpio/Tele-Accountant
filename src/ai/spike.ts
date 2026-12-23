import { z } from "zod";
import {
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  type Env,
} from "../env";

export const SpikeAiOutputSchema = z.object({
  reply: z.string().min(1),
  word_count: z.number().int().nonnegative(),
});

export type SpikeAiOutput = z.infer<typeof SpikeAiOutputSchema>;

export type AiProvider = "gemini" | "openrouter";

export interface SpikeAiResult {
  ok: boolean;
  provider: AiProvider;
  model: string;
  fallbackUsed: boolean;
  locationBlocked: boolean;
  httpStatus?: number;
  latencyMs: number;
  data?: SpikeAiOutput;
  error?: string;
}

interface ProviderCallOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

const SPIKE_RESPONSE_JSON_SCHEMA = {
  type: "object",
  properties: {
    reply: {
      type: "string",
      description: "A short Vietnamese acknowledgement echoing the user text.",
    },
    word_count: {
      type: "integer",
      description: "Number of whitespace-separated words in the user text.",
    },
  },
  required: ["reply", "word_count"],
} as const;

export function isLocationUnsupportedError(
  httpStatus: number | undefined,
  rawBody: string,
): boolean {
  const lower = rawBody.toLowerCase();
  if (lower.includes("user location is not supported")) {
    return true;
  }
  if (
    httpStatus === 400 &&
    lower.includes("failed_precondition") &&
    lower.includes("location")
  ) {
    return true;
  }
  return false;
}

function buildSpikePrompt(userText: string): string {
  return [
    "You are testing connectivity for a Vietnamese personal expense bot.",
    "Return JSON only matching the schema.",
    "- reply: a concise Vietnamese sentence (max 15 words) confirming receipt of the message.",
    "- word_count: integer count of words in the user message.",
    `User message: ${JSON.stringify(userText)}`,
  ].join("\n");
}

function parseJsonFromText(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const jsonText = fenced?.[1] ?? trimmed;
  return JSON.parse(jsonText);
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

export async function callGeminiSpike(
  userText: string,
  options: ProviderCallOptions,
): Promise<SpikeAiResult> {
  const startedAt = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(options.model)}:generateContent`;

  try {
    const response = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": options.apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [{ text: buildSpikePrompt(userText) }],
            },
          ],
          generationConfig: {
            responseMimeType: "application/json",
            responseJsonSchema: SPIKE_RESPONSE_JSON_SCHEMA,
            thinkingConfig: {
              thinkingLevel: "MINIMAL",
            },
          },
        }),
      },
      options.timeoutMs,
      fetchImpl,
    );

    const rawBody = await response.text();
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      const locationBlocked = isLocationUnsupportedError(response.status, rawBody);
      return {
        ok: false,
        provider: "gemini",
        model: options.model,
        fallbackUsed: false,
        locationBlocked,
        httpStatus: response.status,
        latencyMs,
        error: `Gemini HTTP ${response.status}: ${rawBody.slice(0, 300)}`,
      };
    }

    const parsedBody = JSON.parse(rawBody) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ text?: string }>;
        };
      }>;
    };

    const text = parsedBody.candidates?.[0]?.content?.parts
      ?.map((part) => part.text ?? "")
      .join("")
      .trim();

    if (!text) {
      return {
        ok: false,
        provider: "gemini",
        model: options.model,
        fallbackUsed: false,
        locationBlocked: false,
        httpStatus: response.status,
        latencyMs,
        error: "Gemini returned an empty response body.",
      };
    }

    const validated = SpikeAiOutputSchema.safeParse(parseJsonFromText(text));
    if (!validated.success) {
      return {
        ok: false,
        provider: "gemini",
        model: options.model,
        fallbackUsed: false,
        locationBlocked: false,
        httpStatus: response.status,
        latencyMs,
        error: `Gemini JSON schema mismatch: ${validated.error.message}`,
      };
    }

    return {
      ok: true,
      provider: "gemini",
      model: options.model,
      fallbackUsed: false,
      locationBlocked: false,
      httpStatus: response.status,
      latencyMs,
      data: validated.data,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      provider: "gemini",
      model: options.model,
      fallbackUsed: false,
      locationBlocked: false,
      latencyMs,
      error: isAbort
        ? `Gemini request timed out after ${options.timeoutMs}ms`
        : `Gemini request error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function callOpenRouterSpike(
  userText: string,
  options: ProviderCallOptions,
): Promise<SpikeAiResult> {
  const startedAt = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;

  try {
    const response = await fetchWithTimeout(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content:
                buildSpikePrompt(userText) +
                '\nOutput JSON object with keys "reply" (string) and "word_count" (integer).',
            },
          ],
        }),
      },
      options.timeoutMs,
      fetchImpl,
    );

    const rawBody = await response.text();
    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      return {
        ok: false,
        provider: "openrouter",
        model: options.model,
        fallbackUsed: false,
        locationBlocked: false,
        httpStatus: response.status,
        latencyMs,
        error: `OpenRouter HTTP ${response.status}: ${rawBody.slice(0, 300)}`,
      };
    }

    const parsedBody = JSON.parse(rawBody) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = parsedBody.choices?.[0]?.message?.content?.trim();
    if (!text) {
      return {
        ok: false,
        provider: "openrouter",
        model: options.model,
        fallbackUsed: false,
        locationBlocked: false,
        httpStatus: response.status,
        latencyMs,
        error: "OpenRouter returned an empty response.",
      };
    }

    const validated = SpikeAiOutputSchema.safeParse(parseJsonFromText(text));
    if (!validated.success) {
      return {
        ok: false,
        provider: "openrouter",
        model: options.model,
        fallbackUsed: false,
        locationBlocked: false,
        httpStatus: response.status,
        latencyMs,
        error: `OpenRouter JSON schema mismatch: ${validated.error.message}`,
      };
    }

    return {
      ok: true,
      provider: "openrouter",
      model: options.model,
      fallbackUsed: false,
      locationBlocked: false,
      httpStatus: response.status,
      latencyMs,
      data: validated.data,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      provider: "openrouter",
      model: options.model,
      fallbackUsed: false,
      locationBlocked: false,
      latencyMs,
      error: isAbort
        ? `OpenRouter request timed out after ${options.timeoutMs}ms`
        : `OpenRouter request error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runSpikeAi(
  userText: string,
  env: Env,
  options: { allowFallback?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<SpikeAiResult> {
  const allowFallback = options.allowFallback ?? true;
  const parsedTimeout = Number(env.AI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_AI_TIMEOUT_MS;

  const primary: AiProvider =
    env.AI_PRIMARY_PROVIDER?.trim().toLowerCase() === "openrouter"
      ? "openrouter"
      : "gemini";
  const geminiModel = env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const openRouterModel =
    env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;

  const callProvider = (provider: AiProvider): Promise<SpikeAiResult> => {
    if (provider === "gemini") {
      if (!env.GEMINI_API_KEY?.trim()) {
        return Promise.resolve({
          ok: false,
          provider: "gemini",
          model: geminiModel,
          fallbackUsed: false,
          locationBlocked: false,
          latencyMs: 0,
          error: "GEMINI_API_KEY is not configured.",
        });
      }
      return callGeminiSpike(userText, {
        apiKey: env.GEMINI_API_KEY.trim(),
        model: geminiModel,
        timeoutMs,
        fetchImpl: options.fetchImpl,
      });
    }

    if (!env.OPENROUTER_API_KEY?.trim()) {
      return Promise.resolve({
        ok: false,
        provider: "openrouter",
        model: openRouterModel,
        fallbackUsed: false,
        locationBlocked: false,
        latencyMs: 0,
        error: "OPENROUTER_API_KEY is not configured.",
      });
    }
    return callOpenRouterSpike(userText, {
      apiKey: env.OPENROUTER_API_KEY.trim(),
      model: openRouterModel,
      timeoutMs,
      fetchImpl: options.fetchImpl,
    });
  };

  const firstResult = await callProvider(primary);
  if (firstResult.ok || !allowFallback) {
    return firstResult;
  }

  const secondary: AiProvider = primary === "gemini" ? "openrouter" : "gemini";
  const hasSecondaryKey =
    secondary === "gemini"
      ? Boolean(env.GEMINI_API_KEY?.trim())
      : Boolean(env.OPENROUTER_API_KEY?.trim());

  if (!hasSecondaryKey) {
    return firstResult;
  }

  const secondResult = await callProvider(secondary);
  return {
    ...secondResult,
    fallbackUsed: true,
    locationBlocked: firstResult.locationBlocked || secondResult.locationBlocked,
  };
}
