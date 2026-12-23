import { parseMessageWithAi } from "../src/ai/parser";
import type { Env } from "../src/env";
import {
  evaluateDraftPipeline,
  looksLikeBankNotification,
  normalizeDraftItem,
} from "../src/ledger/split";
import { loadDevVars, requireEnv } from "./env-loader";

interface LiveFixture {
  label: string;
  text: string;
  check: (result: ReturnType<typeof evaluateDraftPipeline>) => string | null;
}

const FIXTURES: LiveFixture[] = [
  {
    label: "1. chi hộ Minh 150k tiền cơm -> lend 150000",
    text: "chi hộ Minh 150k tiền cơm",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "lend" &&
      r.entries[0]?.amount === 150000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "2. nợ Hùng 200k vé xe -> borrow 200000",
    text: "nợ Hùng 200k vé xe",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "borrow" &&
      r.entries[0]?.amount === 200000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "3. Lan nợ mình 1tr2 -> lend 1200000",
    text: "Lan nợ mình 1tr2",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "lend" &&
      r.entries[0]?.amount === 1200000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "4. Nam trả mình 100k -> payment_in 100000",
    text: "Nam trả mình 100k",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "payment_in" &&
      r.entries[0]?.amount === 100000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "5. mình trả Huy 50k -> payment_out 50000",
    text: "mình trả Huy 50k",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "payment_out" &&
      r.entries[0]?.amount === 50000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "6. trả hộ Nam, Lan ăn trưa 150k chia 3 -> two lends of 50000",
    text: "trả hộ Nam, Lan ăn trưa 150k chia 3",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 2 &&
      r.entries.every((e) => e.kind === "lend" && e.amount === 50000)
        ? null
        : JSON.stringify(r),
  },
  {
    label: "7. chia đôi 90k với Nam -> lend 45000",
    text: "chia đôi 90k với Nam",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 1 &&
      r.entries[0]?.kind === "lend" &&
      r.entries[0]?.amount === 45000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "8. several lines in one message -> 2 entries",
    text: "chi hộ Minh 50k cafe\nnợ Hùng 120k xăng",
    check: (r) =>
      r.status === "ready" &&
      r.entries.length === 2 &&
      r.entries[0]?.amount === 50000 &&
      r.entries[1]?.amount === 120000
        ? null
        : JSON.stringify(r),
  },
  {
    label: "9. message with no amount -> nothing saved",
    text: "hôm nay đi ăn với Minh vui quá",
    check: (r) =>
      r.status === "ready" && r.entries.length === 0 ? null : JSON.stringify(r),
  },
  {
    label: "10. forwarded bank notification -> draft confirm_bank",
    text: "SD TK 0123456789 +100,000 VND luc 14:00. ND: NAM chuyen tien com",
    check: (r) =>
      r.status === "clarify" && r.question.kind === "confirm_bank"
        ? null
        : JSON.stringify(r),
  },
];

async function main() {
  loadDevVars();
  const env = {
    AI_PRIMARY_PROVIDER: "openrouter",
    OPENROUTER_API_KEY: requireEnv("OPENROUTER_API_KEY"),
    OPENROUTER_MODEL: "google/gemini-2.5-flash-lite",
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AI_TIMEOUT_MS: "8000",
  } as Env;

  let passed = 0;
  const latencies: number[] = [];

  for (const fx of FIXTURES) {
    const ai = await parseMessageWithAi({
      messageText: fx.text,
      today: "2026-12-23",
      people: [],
      aliases: [],
      env,
    });
    latencies.push(ai.latencyMs);

    if (!ai.ok || !ai.data) {
      console.log(`FAIL | ${fx.label} | AI error: ${ai.error}`);
      continue;
    }

    const items = ai.data.items
      .filter((i) => i.amount !== null && i.amount > 0 && i.people.length > 0)
      .map((i) =>
        normalizeDraftItem({
          kind: i.kind ?? null,
          people: i.people,
          amount: Math.round(i.amount!),
          amount_is_total: i.amount_is_total,
          split: i.split,
          include_me: i.include_me,
          split_divisor: i.split_divisor ?? null,
          note: i.note ?? "",
          date: i.date ?? "2026-12-23",
        }),
      );

    const evaluated = evaluateDraftPipeline({
      items,
      people: [],
      aliases: [],
      photoFileId: null,
      sourceUpdateId: 1,
      isBankNotification:
        Boolean(ai.data.is_bank_notification) ||
        looksLikeBankNotification(fx.text),
      confirmedBank: false,
    });

    const err = fx.check(evaluated);
    if (!err) {
      passed++;
      console.log(`PASS | ${ai.latencyMs}ms | ${fx.label}`);
    } else {
      console.log(`FAIL | ${ai.latencyMs}ms | ${fx.label}`);
      console.log(`     raw AI: ${JSON.stringify(ai.data)}`);
      console.log(`     eval:   ${err}`);
    }
  }

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length / 2)] ?? 0;
  console.log(`\nLive AI fixtures: ${passed}/${FIXTURES.length} passed | median AI latency: ${p50}ms`);
  if (passed < FIXTURES.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
