import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  timingSafeEqual,
  verifyWebhookSecret,
} from "../src/utils/security";

describe("security helpers", () => {
  it("compares strings in constant time", () => {
    expect(timingSafeEqual("secret-123", "secret-123")).toBe(true);
    expect(timingSafeEqual("secret-123", "secret-124")).toBe(false);
    expect(timingSafeEqual("short", "much-longer-secret")).toBe(false);
  });

  it("verifies Telegram webhook secret header", () => {
    expect(verifyWebhookSecret("my-secret", "my-secret")).toBe(true);
    expect(verifyWebhookSecret("wrong", "my-secret")).toBe(false);
    expect(verifyWebhookSecret(undefined, "my-secret")).toBe(false);
    expect(verifyWebhookSecret("my-secret", "")).toBe(false);
  });

  it("escapes HTML entities safely", () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;",
    );
  });
});
