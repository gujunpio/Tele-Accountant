import { describe, expect, it } from "vitest";
import {
  getOpenBalances,
  getOrCreatePerson,
  insertEntries,
  listAliases,
  listPeople,
  softDeleteEntries,
} from "../src/db/ledger";
import type { Env } from "../src/env";
import { createApp } from "../src/index";
import { computeTelegramInitDataHash } from "../src/utils/telegram-auth";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const BOT_TOKEN = "123456789:TEST_BOT_TOKEN";
const OWNER_ID = 100001;
const NOW_DATE = new Date("2026-12-24T12:00:00Z");
const NOW_SEC = Math.floor(NOW_DATE.getTime() / 1000);

async function makeAuthHeaders(): Promise<Record<string, string>> {
  const pairs: Array<[string, string]> = [
    ["auth_date", String(NOW_SEC - 10)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", JSON.stringify({ id: OWNER_ID, first_name: "Owner" })],
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = await computeTelegramInitDataHash(
    pairs.map(([k, v]) => `${k}=${v}`).join("\n"),
    BOT_TOKEN,
  );
  const sp = new URLSearchParams();
  for (const [k, v] of pairs) sp.set(k, v);
  sp.set("hash", hash);
  return { "X-Telegram-Init-Data": sp.toString() };
}

describe("People management (delete unused, rename, merge)", () => {
  it("deletes an unused misidentified person even if they had soft-deleted entries, and blocks deleting people with active entries", async () => {
    const { db } = createSqliteD1();
    const { person: wrongName } = await getOrCreatePerson(db, OWNER_ID, "Cơm Trưa");
    const { person: minh } = await getOrCreatePerson(db, OWNER_ID, "Minh");

    const { entries } = await insertEntries(db, OWNER_ID, [
      {
        person_id: wrongName.id,
        person_name: wrongName.name,
        kind: "lend",
        amount: 50000,
        note: "nhầm",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 1,
      },
      {
        person_id: minh.id,
        person_name: minh.name,
        kind: "lend",
        amount: 100000,
        note: "cafe",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 2,
      },
    ]);

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(OWNER_ID),
    };
    const app = createApp({ botOptions: { now: () => NOW_DATE } });
    const headers = await makeAuthHeaders();

    // Cannot delete while an active entry exists (409)
    const blocked = await app.request(
      `/api/app/people/${wrongName.id}`,
      { method: "DELETE", headers },
      env,
    );
    expect(blocked.status).toBe(409);

    // Soft-delete the erroneous entry -> now active_count is 0 -> delete succeeds cleanly!
    await softDeleteEntries(db, OWNER_ID, [entries[0]!.id]);
    const deleted = await app.request(
      `/api/app/people/${wrongName.id}`,
      { method: "DELETE", headers },
      env,
    );
    expect(deleted.status).toBe(200);

    const remaining = await listPeople(db, OWNER_ID);
    expect(remaining.map((p) => p.name)).toEqual(["Minh"]);
  });

  it("renames a person and merges a duplicate/typo person into the right person", async () => {
    const { db } = createSqliteD1();
    const { person: minhTypo } = await getOrCreatePerson(db, OWNER_ID, "Minhh");
    const { person: minhReal } = await getOrCreatePerson(db, OWNER_ID, "Minh");
    const { person: huyTypo } = await getOrCreatePerson(db, OWNER_ID, "Huyy");

    await insertEntries(db, OWNER_ID, [
      {
        person_id: minhTypo.id,
        person_name: minhTypo.name,
        kind: "lend",
        amount: 60000,
        note: "trà sữa",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 10,
      },
      {
        person_id: minhReal.id,
        person_name: minhReal.name,
        kind: "lend",
        amount: 40000,
        note: "bánh mì",
        entry_date: "2026-12-24",
        photo_file_id: null,
        source_update_id: 11,
      },
    ]);

    const env: Env = {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: "sec",
      ALLOWED_TELEGRAM_USER_ID: String(OWNER_ID),
    };
    const app = createApp({ botOptions: { now: () => NOW_DATE } });
    const headers = {
      ...(await makeAuthHeaders()),
      "Content-Type": "application/json",
    };

    // Rename "Huyy" -> "Huy"
    const renameOk = await app.request(
      `/api/app/people/${huyTypo.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "Huy" }),
      },
      env,
    );
    expect(renameOk.status).toBe(200);

    // Rename "Minhh" -> "Minh" should fail cleanly with conflict hint
    const renameConflict = await app.request(
      `/api/app/people/${minhTypo.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "Minh" }),
      },
      env,
    );
    expect(renameConflict.status).toBe(400);

    // Merge "Minhh" -> "Minh" (rememberAlias = false so AI typo isn't saved as alias)
    const mergeRes = await app.request(
      `/api/app/people/${minhTypo.id}/merge`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          targetPersonId: minhReal.id,
          rememberAlias: false,
        }),
      },
      env,
    );
    expect(mergeRes.status).toBe(200);

    // Minh now has combined 100,000đ open balance, "Minhh" is gone, no typo alias stored
    const balances = await getOpenBalances(db, OWNER_ID);
    expect(balances).toHaveLength(1);
    expect(balances[0]?.person_name).toBe("Minh");
    expect(balances[0]?.net).toBe(100000);
    expect((await listPeople(db, OWNER_ID)).map((p) => p.name)).toEqual(["Huy", "Minh"]);
    expect(await listAliases(db, OWNER_ID)).toHaveLength(0);
  });
});
