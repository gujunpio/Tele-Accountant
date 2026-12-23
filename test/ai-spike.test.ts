import { describe, expect, it, vi } from "vitest";
import {
  callGeminiSpike,
  isLocationUnsupportedError,
  runSpikeAi,
} from "../src/ai/spike";
import type { Env } from "../src/env";
import { createMockD1 } from "./helpers/mock-d1";

function createTestEnv(overrides: Partial<Env> = {}): Env {
  const { db } = createMockD1();
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    TELEGRAM_WEBHOOK_SECRET: "test-secret",
    GEMINI_API_KEY: "gemini-test-key",
    GEMINI_MODEL: "gemini-3.1-flash-lite",
    ...overrides,
  };
}

describe("Gemini spike client", () => {
  it("detects 'User location is not supported' errors", () => {
    expect(
      isLocationUnsupportedError(
        400,
        JSON.stringify({
          error: {
            code: 400,
            message: "User location is not supported for the API use.",
            status: "FAILED_PRECONDITION",
          },
        }),
      ),
    ).toBe(true);

    expect(isLocationUnsupportedError(429, "Quota exceeded")).toBe(false);
  });

  it("sends structured JSON schema and MINIMAL thinkingLevel to Gemini", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      reply: "Đã nhận tin nhắn kiểm tra.",
                      word_count: 6,
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const result = await callGeminiSpike("chi hộ Minh 150k tiền cơm", {
      apiKey: "test-key",
      model: "gemini-3.1-flash-lite",
      timeoutMs: 8000,
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe("gemini");
    expect(result.data).toEqual({
      reply: "Đã nhận tin nhắn kiểm tra.",
      word_count: 6,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    const headers = init?.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("test-key");
    const parsedBody = JSON.parse(String(init?.body));
    expect(parsedBody.generationConfig.responseMimeType).toBe(
      "application/json",
    );
    expect(parsedBody.generationConfig.thinkingConfig.thinkingLevel).toBe(
      "MINIMAL",
    );
    expect(parsedBody.generationConfig.responseJsonSchema.required).toEqual([
      "reply",
      "word_count",
    ]);
  });

  it("flags locationBlocked and does not fall back when allowFallback is false", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: "User location is not supported for the API use.",
            status: "FAILED_PRECONDITION",
          },
        }),
        { status: 400 },
      ),
    );

    const env = createTestEnv({ OPENROUTER_API_KEY: "or-key" });
    const result = await runSpikeAi("test", env, {
      allowFallback: false,
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(false);
    expect(result.locationBlocked).toBe(true);
    expect(result.fallbackUsed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to OpenRouter when Gemini fails and allowFallback is true", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: "User location is not supported" },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply: "OpenRouter đã phản hồi.",
                    word_count: 1,
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const env = createTestEnv({ OPENROUTER_API_KEY: "or-key" });
    const result = await runSpikeAi("test", env, {
      allowFallback: true,
      fetchImpl: fetchMock,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe("openrouter");
    expect(result.fallbackUsed).toBe(true);
    expect(result.locationBlocked).toBe(true);
    expect(result.data?.reply).toBe("OpenRouter đã phản hồi.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
