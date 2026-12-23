import { loadDevVars, requireEnv } from "./env-loader";

interface SpikeCheckResponse {
  ok: boolean;
  colo: string;
  d1Ms: number;
  processedCount: number;
  provider: string;
  model: string;
  fallbackUsed: boolean;
  locationBlocked: boolean;
  httpStatus?: number;
  aiMs: number;
  totalMs: number;
  output: { reply: string; word_count: number } | null;
  error: string | null;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

async function main(): Promise<void> {
  loadDevVars();

  const workerUrl = requireEnv("WORKER_URL").replace(/\/+$/, "");
  const webhookSecret = requireEnv("TELEGRAM_WEBHOOK_SECRET");

  const args = process.argv.slice(2);
  const countArg = args.find((a) => a.startsWith("--count="));
  const count = countArg ? Number(countArg.split("=")[1]) : 20;
  const allowFallback = args.includes("--fallback");

  if (!Number.isInteger(count) || count < 1) {
    throw new Error("--count must be a positive integer.");
  }

  const endpoint = `${workerUrl}/api/spike/gemini-check${allowFallback ? "?fallback=1" : ""}`;
  console.log(`Running ${count} consecutive spike checks against: ${endpoint}`);
  console.log("");

  let successCount = 0;
  let locationBlockedCount = 0;
  const e2eLatencies: number[] = [];
  const workerTotalLatencies: number[] = [];
  const aiLatencies: number[] = [];
  const d1Latencies: number[] = [];
  const colos = new Set<string>();

  for (let i = 1; i <= count; i++) {
    const start = Date.now();
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": webhookSecret,
        },
        body: JSON.stringify({
          text: `chi hộ Minh ${100 + i}k tiền cơm lần ${i}`,
        }),
      });
      const e2eMs = Date.now() - start;
      const body = (await res.json()) as SpikeCheckResponse;

      e2eLatencies.push(e2eMs);
      if (typeof body.totalMs === "number") workerTotalLatencies.push(body.totalMs);
      if (typeof body.aiMs === "number") aiLatencies.push(body.aiMs);
      if (typeof body.d1Ms === "number") d1Latencies.push(body.d1Ms);
      if (body.colo) colos.add(body.colo);

      if (body.locationBlocked) {
        locationBlockedCount++;
      }

      if (res.ok && body.ok) {
        successCount++;
        console.log(
          `#${String(i).padStart(2, "0")} OK   | colo=${body.colo} | provider=${body.provider}/${body.model} | D1=${body.d1Ms}ms | AI=${body.aiMs}ms | worker=${body.totalMs}ms | e2e=${e2eMs}ms`,
        );
      } else {
        console.log(
          `#${String(i).padStart(2, "0")} FAIL | colo=${body.colo ?? "?"} | status=${res.status} | locationBlocked=${body.locationBlocked} | e2e=${e2eMs}ms | error=${body.error ?? "unknown"}`,
        );
      }
    } catch (err) {
      const e2eMs = Date.now() - start;
      console.log(
        `#${String(i).padStart(2, "0")} ERR  | e2e=${e2eMs}ms | ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const sortNum = (arr: number[]) => [...arr].sort((a, b) => a - b);
  const sE2e = sortNum(e2eLatencies);
  const sAi = sortNum(aiLatencies);
  const sD1 = sortNum(d1Latencies);
  const sWorker = sortNum(workerTotalLatencies);

  console.log("");
  console.log("=== Phase 0 Spike Summary ===");
  console.log(`Success: ${successCount}/${count}`);
  console.log(`Cloudflare colos hit: ${Array.from(colos).join(", ") || "n/a"}`);
  console.log(`Location-blocked count: ${locationBlockedCount}`);
  if (sD1.length > 0) {
    console.log(
      `D1 latency (ms):     min=${sD1[0]}  p50=${percentile(sD1, 50)}  p95=${percentile(sD1, 95)}  max=${sD1[sD1.length - 1]}`,
    );
  }
  if (sAi.length > 0) {
    console.log(
      `AI latency (ms):     min=${sAi[0]}  p50=${percentile(sAi, 50)}  p95=${percentile(sAi, 95)}  max=${sAi[sAi.length - 1]}`,
    );
  }
  if (sWorker.length > 0) {
    console.log(
      `Worker total (ms):   min=${sWorker[0]}  p50=${percentile(sWorker, 50)}  p95=${percentile(sWorker, 95)}  max=${sWorker[sWorker.length - 1]}`,
    );
  }
  if (sE2e.length > 0) {
    console.log(
      `End-to-end HTTP(ms): min=${sE2e[0]}  p50=${percentile(sE2e, 50)}  p95=${percentile(sE2e, 95)}  max=${sE2e[sE2e.length - 1]}`,
    );
  }

  if (locationBlockedCount > 0) {
    console.log("");
    console.log(
      'WARNING: Detected "User location is not supported" from Gemini.',
    );
    console.log(
      'Next step: enable Smart Placement ("placement": { "mode": "smart" }) in wrangler.jsonc and re-test, or set AI_PRIMARY_PROVIDER="openrouter" with OPENROUTER_API_KEY.',
    );
  }

  if (successCount < count) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
