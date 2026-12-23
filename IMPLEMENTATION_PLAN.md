# Implementation Plan: Personal Debt & Shared-Expense Telegram Bot (v2)

## 0. Instructions for the coding agent

- Work **one phase at a time**. After each phase run the tests, report against the acceptance criteria, and stop for user review.
- The existing code (`Code.gs`, `Index.html`, `cloudflare-worker.js`) is the **behavioural reference**. Copy it into `legacy/` and do not modify it.
- Verify current API details (Wrangler, D1, Telegram Bot API, Gemini model IDs and parameters) in official docs before coding. Do not rely on memory.
- Never commit secrets. Never ask the user to paste code by hand into a web editor.
- **All user-facing text is Vietnamese.** Code, comments, and docs are English.
- The user is not a full-time developer. Give exact commands for every manual step.

## 1. Problems in v1

| Problem | Cause in v1 |
|---|---|
| Slow replies | Apps Script runs AI call, Sheet I/O and Telegram calls in sequence; polling mode adds up to 1 minute |
| Duplicate / retried messages | Apps Script web apps answer with a 302 redirect that Telegram does not accept cleanly |
| Painful updates | Files are copy-pasted into the editor and redeployed by hand |
| **Security hole** | Web app access is "Anyone" and `getDashboardData`, `addTransactionFromUI`, `deleteTransactionFromUI`, etc. check no identity |
| Forgeable webhook | `doPost` does not verify that the request comes from Telegram |
| Wrong settlement | "Mark paid" closes all open entries of a person, including ones added after the invoice |
| Slow bulk settle | `settlePersonFromUI` re-reads the sheet for every entry |
| Silent bad data | If the AI call fails, a regex guesses the name and saves it |
| Fragile messages | Names are not HTML-escaped; names inside `callback_data` can exceed 64 bytes |

## 2. Target architecture

```
Telegram ──webhook──> Cloudflare Worker (TypeScript) ──> D1 (SQLite)
Mini App ──HTTPS API──┘          │
(static assets, same Worker)     ├──> Gemini API (fallback: OpenRouter)
                                 └──> img.vietqr.io (QR image URL)
```

- Libraries: `grammy` (bot), `hono` (API), `zod` (validation), `vitest` (tests). Mini App in vanilla HTML/JS/CSS with no build step.
- Stay within the Workers Free plan (10 ms CPU per request; network waiting does not count). No server-side image rendering.
- One-command deploy: `npm run deploy` (tests, migrations, `wrangler deploy`).

**Alternatives rejected:** keeping Apps Script with `clasp` (fixes deployment, not latency or the webhook redirect); VPS with long polling (needs an always-on server).

## 3. UX principles

1. **Instant feedback:** send a `typing` action at once.
2. **Save first, undo easily:** clear messages are saved immediately with buttons `↩️ Hoàn tác` `✏️ Sửa` `🔄 Đảo chiều`.
3. **Ask only when unsure:** unknown direction, similar names, or unclear split → one question with buttons. Nothing is saved until answered.
4. **One message, one confirmation card**, even for several entries. Edit the card in place.
5. **Plain wording:** `Nam nợ bạn 75.000đ` / `Bạn nợ Huy 50.000đ`.
6. **Never guess silently:** if AI fails, say so and offer the form.

### Commands
| Command | Action |
|---|---|
| `/start` | Help and Mini App button |
| `/no` | Open balances per person |
| `/chot` | Pick a person (and month), create invoice |
| `/lichsu` | Last 10 entries with edit/undo |
| `/xuat` | Send all data as CSV (UTF-8 BOM) |

Also set the chat menu button to open the Mini App.

## 4. Data model (D1)

```sql
people(id INTEGER PK, name TEXT, name_norm TEXT UNIQUE)
aliases(alias_norm TEXT PK, person_id INTEGER)
entries(id INTEGER PK, person_id INTEGER, kind TEXT, amount INTEGER CHECK(amount>0),
        note TEXT, entry_date TEXT, photo_file_id TEXT, source_update_id INTEGER,
        settlement_id INTEGER, deleted_at TEXT, created_at TEXT)
settlements(id INTEGER PK, person_id INTEGER, month TEXT, net INTEGER,
            status TEXT, created_at TEXT, paid_at TEXT)  -- issued | paid | void
settlement_entries(settlement_id INTEGER, entry_id INTEGER, PRIMARY KEY(settlement_id, entry_id))
drafts(id TEXT PK, payload TEXT, expires_at TEXT)
processed_updates(update_id INTEGER PK, created_at TEXT)
```

- `kind`: `lend` (they owe me), `borrow` (I owe them), `payment_in` (they paid me), `payment_out` (I paid them).
- `net = lend - borrow - payment_in + payment_out`. Positive means they owe me.
- Money is integer VND. Timezone `Asia/Ho_Chi_Minh`.
- Deletes are soft. Index `entries(person_id, settlement_id, entry_date)`.
- Settlement snapshots the entry IDs. Marking paid sets `settlement_id` on **only those entries**, in one batch. If any entry changed or was settled elsewhere, void the invoice and ask to reissue.

## 5. Message parsing

1. Commands and buttons never call AI.
2. Call Gemini with structured JSON output and minimal thinking. Default model `gemini-3.1-flash-lite` (configurable); 8 s timeout; fall back to OpenRouter.
3. Send only the message text, today's date, and known names/aliases. Never send bank details.
4. Validate with `zod`:

```json
{"items":[{"kind":"lend|borrow|payment_in|payment_out","people":["Nam"],
  "amount":150000,"amount_is_total":true,"split":"none|equal",
  "include_me":null,"note":"ăn trưa","date":"2026-12-23"}],
 "unclear":null}
```

5. **Code, not AI, does all arithmetic.** Equal split: integer division; remainder goes to the user's share if included, otherwise to the first person.
6. `include_me = null` on a split → ask with buttons showing each resulting amount.
7. Name matching: exact normalized name or alias → use it. Similar → ask, then remember the alias. New → create and mark `(mới)` on the card.

Test fixtures (minimum):
- `chi hộ Minh 150k tiền cơm` → lend 150000
- `nợ Hùng 200k vé xe` → borrow 200000
- `Lan nợ mình 1tr2` → lend 1200000
- `Nam trả mình 100k` → payment_in 100000
- `mình trả Huy 50k` → payment_out 50000
- `trả hộ Nam, Lan ăn trưa 150k chia 3` → two lends of 50000
- `chia đôi 90k với Nam` → lend 45000
- several lines in one message
- message with no amount → nothing saved
- forwarded bank notification text → draft, always confirm

## 6. Security (required from Phase 1)

- Webhook: set `secret_token`; reject requests whose `X-Telegram-Bot-Api-Secret-Token` header differs.
- Bot: only `ALLOWED_TELEGRAM_USER_ID`, private chats only. If unset, refuse everything except `/myid`.
- API: every request sends Telegram `initData`; verify the HMAC signature, `auth_date` age, and user ID server-side.
- Open the Mini App from a `web_app` button so `initData` is present.
- Secrets via `wrangler secret put`. Parameterized SQL only. Escape all user text in HTML messages and in the DOM.
- `callback_data` carries short IDs only.

## 7. Webhook flow

1. Verify secret, then `INSERT OR IGNORE` into `processed_updates`; stop if already present.
2. Return 200 immediately; process inside `ctx.waitUntil`.
3. On any error, send the user a Vietnamese error message with a `Thử lại` button (keep the text in `drafts`).
4. Photo with caption → parse caption, store `file_id`. Photo alone → keep a draft for 10 minutes. No OCR.

## 8. Mini App

Three tabs, mobile first, following Telegram theme colours:
- **Ghi nhanh:** amount with quick chips (`000`, 50k, 100k), people chips (multi-select), direction toggle, note, split preview.
- **Công nợ:** balances per person → tap for entries → edit or delete with undo.
- **Chốt sổ:** choose person and month (default: all open), preview invoice, send to my chat.

Show cached data first, then refresh. One API call per screen.

### Invoice
- Title, person, period, dated lines with sign, totals, net amount.
- If `net > 0`: VietQR image, bank, account number, holder name, transfer memo containing the settlement ID.
  URL: `https://img.vietqr.io/image/{BANK}-{ACCOUNT}-compact2.png?amount=&addInfo=&accountName=`
- If `net < 0`: state how much I owe; no QR with my account.
- Bot sends the QR with a caption (split into two messages if over 1024 characters).
- Mini App draws a single shareable PNG on a canvas and uploads it to the bot, which sends it to my chat for forwarding.
- Buttons: `✅ Đã thanh toán`, `Huỷ phiếu`.

## 9. Project layout

```
src/{index.ts, bot/, api/, ledger/, ai/, invoice/, db/}
public/{index.html, app.js, styles.css}
migrations/   scripts/{setup-webhook.ts, import-v1.ts}
test/         legacy/   wrangler.jsonc   .dev.vars.example   README.md
```

## 10. Phases and acceptance criteria

**Phase 0 — Spike.** Deploy an echo bot with secret check, one D1 query, one Gemini call.
✅ Gemini succeeds from the deployed Worker on 20 consecutive tries. Watch for "User location is not supported"; if it appears, try Smart Placement or use OpenRouter as primary, and report to the user.
✅ Record end-to-end latency.

**Phase 1 — Core bot.** Schema, parsing, save/undo/flip, clarifications, `/no`, `/lichsu`, security.
✅ All fixtures pass. ✅ Resending an update creates no duplicate. ✅ Another Telegram account gets nothing. ✅ Typical reply under 3 s.

**Phase 2 — Settlement.** `/chot`, invoice, VietQR, mark paid, void.
✅ An entry added after issuing stays open after payment. ✅ Scanned QR shows correct account and amount in a banking app.

**Phase 3 — Mini App.**
✅ API returns 401 without valid `initData`. ✅ Works on a real phone in light and dark mode.

**Phase 4 — Migration and export.** Import the v1 `GiaoDich` tab from CSV (`chi_ho→lend`, `no→borrow`, `da_chot` → closed). Add `/xuat` and a weekly CSV backup sent to my chat (cron).
✅ Dry run shows per-person balances equal to v1. ✅ Running the import twice adds nothing.

**Cut-over:** verify balances, point the webhook to the new Worker, then disable the old Apps Script deployment and its triggers.

**Out of scope for now:** OCR, multiple users, automatic bank reconciliation, live Google Sheets sync.

## 11. What the user must provide

Cloudflare account, Node.js LTS, Telegram bot token, Telegram user ID, Gemini key, OpenRouter key (optional), bank code, account number, holder name, CSV export of `GiaoDich`.
