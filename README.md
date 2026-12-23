# Personal Debt & Shared-Expense Telegram Bot (v2)

Cloudflare Workers (TypeScript) + D1 (SQLite) + Telegram Bot (`grammy`) + Hono + Telegram Mini App + OpenRouter / Gemini AI + VietQR.

## Completed Phases

- **Phase 0 — Spike:** Secret-verified webhook, D1 deduplication, AI latency & geo-block verification (20/20 pass, median ~1.1s via OpenRouter primary + Gemini fallback).
- **Phase 1 — Core Bot:** Full D1 schema, AI structured JSON parsing (`zod`), deterministic VND split arithmetic, save/undo/restore/edit/flip cards, clarifications (direction, split `include_me`, similar names + aliases, bank notifications), `/no`, `/lichsu`, photo drafts.
- **Phase 2 — Settlement & VietQR:** Snapshotted `/chot` invoices, framed VietQR + Napas 247 PNG, atomic pay/void with stale-entry protection, automatic >1024-char split.
- **Phase 3 — Mini App:** Mobile-first 3-tab Mini App (`Ghi nhanh`, `Công nợ`, `Chốt sổ`) in vanilla HTML/CSS/JS with Telegram theme support (light & dark), HMAC-SHA256 `initData` auth, cached-first loading, and 2x retina `<canvas>` PNG invoice export sent straight to chat.
- **Phase 4 — Migration & Export:** Idempotent v1 `GiaoDich` CSV importer (`scripts/import-v1.ts`), `/xuat` UTF-8 BOM CSV export, and weekly automatic CSV backup cron (`0 1 * * 1` = Mondays 08:00 `Asia/Ho_Chi_Minh`).

Legacy v1 reference files remain unmodified in `legacy/`.

## Common Commands

```bash
# Local verification
npm run typecheck
npm test

# One-command production deploy (typecheck + tests + remote D1 migrations + wrangler deploy)
npm run deploy

# Register Telegram webhook, slash commands, and Mini App chat menu button
npm run webhook:setup

# Import v1 Google Sheets "GiaoDich" CSV export (dry run first!)
npm run import:v1 -- "path/to/GiaoDich.csv" --dry-run
npm run import:v1 -- "path/to/GiaoDich.csv" --remote
```

## Cut-over Checklist (from v1 Google Apps Script)

1. Export the `GiaoDich` tab from your v1 Google Sheet as CSV (`File -> Download -> Comma Separated Values (.csv)`).
2. Run a dry run to verify every per-person open balance matches your v1 `TongHop` tab:
   ```cmd
   npm run import:v1 -- "C:\path\to\GiaoDich.csv" --dry-run
   ```
3. Run the remote import (safe to run multiple times — duplicate rows are ignored via `external_id`):
   ```cmd
   npm run import:v1 -- "C:\path\to\GiaoDich.csv" --remote
   ```
4. Verify `/no` on Telegram matches your v1 `TongHop` tab.
5. In your old Google Apps Script project:
   - Delete any `pollTelegramUpdates` time-driven triggers (**Triggers** in the left sidebar).
   - Archive/disable the old Web App deployment (**Deploy -> Manage deployments -> Archive**).
   - Delete the old proxy Worker if you used `legacy/cloudflare-worker.js`.
