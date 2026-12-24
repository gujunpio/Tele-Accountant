import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadDevVars } from "./env-loader";
import {
  buildIdempotentImportSql,
  parseV1GiaoDichCsv,
} from "../src/ledger/v1-import";
import { formatVnd } from "../src/utils/format";

function usage(): void {
  console.log(
    [
      "Usage:",
      "  npm run import:v1 -- <path-to-GiaoDich.csv> --dry-run",
      "  npm run import:v1 -- <path-to-GiaoDich.csv> --local",
      "  npm run import:v1 -- <path-to-GiaoDich.csv> --remote",
    ].join("\n"),
  );
}

function main(): void {
  loadDevVars();
  const args = process.argv.slice(2);
  const ownerArg = args.find((a) => a.startsWith("--owner="));
  const ownerUserId = Number(
    ownerArg?.split("=")[1] ?? process.env.ALLOWED_TELEGRAM_USER_ID ?? 0,
  );
  const fileArg = args.find((a) => !a.startsWith("--"));
  if (!fileArg) {
    usage();
    process.exit(1);
  }

  const isLocal = args.includes("--local");
  const isRemote = args.includes("--remote");
  const isDryRun = args.includes("--dry-run") || (!isLocal && !isRemote);

  if (isLocal && isRemote) {
    throw new Error("Specify only one of --local or --remote.");
  }

  const csvPath = resolve(process.cwd(), fileArg);
  const csvText = readFileSync(csvPath, "utf8");
  const parsed = parseV1GiaoDichCsv(csvText);

  console.log(`=== v1 GiaoDich CSV Import (${isDryRun ? "DRY RUN" : isRemote ? "REMOTE D1" : "LOCAL D1"}) ===`);
  console.log(`Source file: ${csvPath}`);
  console.log(
    `Parsed rows: ${parsed.rows.length} (open/chua_chot: ${parsed.openCount}, closed/da_chot: ${parsed.closedCount})`,
  );
  if (parsed.skipped.length > 0) {
    console.log(`Skipped rows: ${parsed.skipped.length}`);
    for (const s of parsed.skipped.slice(0, 10)) {
      console.log(`  - Row ${s.rowNumber}: ${s.reason}`);
    }
  }

  console.log("\nPer-person open balances (matching v1 TongHop):");
  if (parsed.summaryByPerson.length === 0) {
    console.log("  (no entries)");
  } else {
    for (const s of parsed.summaryByPerson) {
      const sign = s.openNet > 0 ? "+" : s.openNet < 0 ? "-" : "";
      const verdict =
        s.openNet > 0
          ? `${s.personName} nợ bạn ${formatVnd(s.openNet)}`
          : s.openNet < 0
            ? `Bạn nợ ${s.personName} ${formatVnd(-s.openNet)}`
            : `${s.personName}: đã cân bằng (0đ)`;
      console.log(
        `  • ${s.personName.padEnd(18)} | chi_ho=${formatVnd(s.openLend).padStart(11)} | no=${formatVnd(s.openBorrow).padStart(11)} | net=${(sign + formatVnd(Math.abs(s.openNet))).padStart(12)} | open=${s.openCount} closed=${s.closedCount}  (${verdict})`,
      );
    }
  }

  if (isDryRun) {
    console.log(
      "\nDry run complete — no database changes were made. Re-run with --local or --remote to import.",
    );
    return;
  }

  if (parsed.rows.length === 0) {
    console.log("\nNo valid rows to import.");
    return;
  }

  const sql = buildIdempotentImportSql(parsed.rows, ownerUserId);
  const tmpDir = resolve(process.cwd(), ".wrangler", "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const sqlFile = resolve(tmpDir, `import-v1-${Date.now()}.sql`);
  writeFileSync(sqlFile, sql, "utf8");

  try {
    const targetFlag = isRemote ? "--remote" : "--local";
    const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
    console.log(`\nExecuting idempotent SQL import on D1 (${targetFlag})...`);
    execFileSync(
      npxCmd,
      [
        "wrangler",
        "d1",
        "execute",
        "accountant-tele-db",
        targetFlag,
        "--file",
        sqlFile,
      ],
      { stdio: "inherit" },
    );
    console.log("\nImport finished cleanly (safe to re-run — duplicates are ignored).");
  } finally {
    rmSync(sqlFile, { force: true });
  }
}

main();
