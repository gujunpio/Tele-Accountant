import { describe, expect, it } from "vitest";
import {
  flipEntries,
  getOpenBalances,
  getOrCreatePerson,
  getRecentEntries,
  insertEntries,
  restoreEntries,
  saveAlias,
  softDeleteEntries,
  updateEntry,
} from "../src/db/ledger";
import { matchPersonName, normalizeName } from "../src/ledger/names";
import {
  computeEqualSplit,
  looksLikeBankNotification,
} from "../src/ledger/split";
import { capitalizeSentence, parseAmountInput } from "../src/utils/format";
import { createSqliteD1 } from "./helpers/sqlite-d1";

describe("name normalization & matching", () => {
  const people = [
    { id: 1, name: "Minh Anh", name_norm: "minh anh" },
    { id: 2, name: "Hùng", name_norm: "hung" },
    { id: 3, name: "Đạt", name_norm: "dat" },
  ];
  const aliases = [{ alias_norm: "a hung", person_id: 2 }];

  it("normalizes Vietnamese diacritics and đ/Đ", () => {
    expect(normalizeName("  Đặng   Hùng ")).toBe("dang hung");
    expect(normalizeName("HÙNG")).toBe("hung");
  });

  it("matches exact person name and alias", () => {
    expect(matchPersonName("hung", people, aliases)).toEqual({
      status: "exact",
      person: people[1],
    });
    expect(matchPersonName("A Hùng", people, aliases)).toEqual({
      status: "exact",
      person: people[1],
    });
    expect(matchPersonName("Dat", people, aliases)).toEqual({
      status: "exact",
      person: people[2],
    });
  });

  it("detects similar names for confirmation", () => {
    const tokenMatch = matchPersonName("Minh", people, aliases);
    expect(tokenMatch.status).toBe("similar");
    if (tokenMatch.status === "similar") {
      expect(tokenMatch.candidates[0]?.id).toBe(1);
    }

    const typoMatch = matchPersonName("Hungg", people, aliases);
    expect(typoMatch.status).toBe("similar");
    if (typoMatch.status === "similar") {
      expect(typoMatch.candidates[0]?.id).toBe(2);
    }
  });

  it("marks genuinely new names as new", () => {
    expect(matchPersonName("Lan", people, aliases)).toEqual({
      status: "new",
      inputName: "Lan",
    });
  });
});

describe("deterministic arithmetic and parsing helpers", () => {
  it("computes equal split with remainder going to user when includeMe=true", () => {
    expect(computeEqualSplit(150000, 2, true)).toEqual([50000, 50000]);
    expect(computeEqualSplit(90000, 1, true)).toEqual([45000]);
    // 100000 / 3 = 33333 remainder 1 -> user absorbs remainder 1
    expect(computeEqualSplit(100000, 2, true)).toEqual([33333, 33333]);
  });

  it("computes equal split with remainder going to first person when includeMe=false", () => {
    expect(computeEqualSplit(100000, 3, false)).toEqual([33334, 33333, 33333]);
    expect(computeEqualSplit(150000, 2, false)).toEqual([75000, 75000]);
  });

  it("parses Vietnamese shorthand amounts and capitalizes sentence notes", () => {
    expect(parseAmountInput("150k")).toBe(150000);
    expect(parseAmountInput("1tr2")).toBe(1200000);
    expect(parseAmountInput("1.5tr")).toBe(1500000);
    expect(parseAmountInput("75.000đ")).toBe(75000);
    expect(parseAmountInput("50000")).toBe(50000);
    expect(parseAmountInput("abc")).toBeNull();
    expect(capitalizeSentence("ăn trưa")).toBe("Ăn trưa");
    expect(capitalizeSentence("đặt vé xe")).toBe("Đặt vé xe");
    expect(capitalizeSentence("  tiền cơm  ")).toBe("Tiền cơm");
  });

  it("detects Vietnamese bank notification texts", () => {
    expect(
      looksLikeBankNotification(
        "SD TK 0123456789 +100,000 VND luc 12:30. ND: NGUYEN VAN NAM chuyen tien",
      ),
    ).toBe(true);
    expect(
      looksLikeBankNotification("MBBank: GD: -200,000 VND toi TRAN VAN HUY"),
    ).toBe(true);
    expect(looksLikeBankNotification("chi hộ Minh 150k tiền cơm")).toBe(false);
  });
});

describe("SQLite D1 ledger operations", () => {
  const OWNER = 100001;

  it("computes net = lend - borrow - payment_in + payment_out accurately", async () => {
    const { db } = createSqliteD1();
    const { person: nam } = await getOrCreatePerson(db, OWNER, "Nam");
    const { person: huy } = await getOrCreatePerson(db, OWNER, "Huy");
    await saveAlias(db, OWNER, "anh nam", nam.id);

    await insertEntries(db, OWNER, [
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "lend",
        amount: 200000,
        note: "ăn trưa",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 1,
      },
      {
        person_id: nam.id,
        person_name: nam.name,
        kind: "payment_in",
        amount: 75000,
        note: "trả trước",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 2,
      },
      {
        person_id: huy.id,
        person_name: huy.name,
        kind: "borrow",
        amount: 100000,
        note: "vé xe",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 3,
      },
      {
        person_id: huy.id,
        person_name: huy.name,
        kind: "payment_out",
        amount: 40000,
        note: "trả bớt",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 4,
      },
    ]);

    const balances = await getOpenBalances(db, OWNER);
    const namBal = balances.find((b) => b.person_id === nam.id);
    const huyBal = balances.find((b) => b.person_id === huy.id);
    expect(namBal?.net).toBe(125000); // 200k - 75k
    expect(huyBal?.net).toBe(-60000); // -100k + 40k
  });

  it("supports soft delete, restore, flip, and update", async () => {
    const { db } = createSqliteD1();
    const { entries } = await insertEntries(db, OWNER, [
      {
        person_id: null,
        person_name: "Minh",
        kind: "lend",
        amount: 150000,
        note: "cơm",
        entry_date: "2026-12-23",
        photo_file_id: null,
        source_update_id: 10,
      },
    ]);
    const id = entries[0]!.id;

    // Flip lend -> borrow
    const flipped = await flipEntries(db, OWNER, [id]);
    expect(flipped[0]?.kind).toBe("borrow");

    // Edit amount & note
    const edited = await updateEntry(db, OWNER, id, { amount: 180000, note: "cơm trưa" });
    expect(edited?.amount).toBe(180000);
    expect(edited?.note).toBe("cơm trưa");

    // Soft delete -> disappears from open balances and recent entries
    await softDeleteEntries(db, OWNER, [id]);
    expect(await getOpenBalances(db, OWNER)).toHaveLength(0);
    expect(await getRecentEntries(db, OWNER, 10)).toHaveLength(0);

    // Restore -> comes back
    await restoreEntries(db, OWNER, [id]);
    expect((await getOpenBalances(db, OWNER))[0]?.net).toBe(-180000);
  });
});
