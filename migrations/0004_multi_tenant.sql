-- Phase 5: Multi-tenant team support (1 shared bot, strictly isolated per-user ledgers)
-- Uses child-first table rebuild so existing rows & foreign keys remain 100% intact.

CREATE TABLE IF NOT EXISTS users (
  telegram_user_id INTEGER PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'blocked')),
  bank_id TEXT NOT NULL DEFAULT '',
  bank_account_no TEXT NOT NULL DEFAULT '',
  bank_account_name TEXT NOT NULL DEFAULT '',
  transfer_owner_name TEXT NOT NULL DEFAULT '',
  static_qr_file_id TEXT,
  qr_slug TEXT UNIQUE,
  daily_ai_limit INTEGER NOT NULL DEFAULT 50,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  owner_user_id INTEGER NOT NULL,
  usage_date TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, usage_date)
);

-- 1. Create new multi-tenant tables preserving exact IDs & schemas
CREATE TABLE people_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL,
  UNIQUE(owner_user_id, name_norm)
);

CREATE TABLE aliases_v2 (
  owner_user_id INTEGER NOT NULL DEFAULT 0,
  alias_norm TEXT NOT NULL,
  person_id INTEGER NOT NULL REFERENCES people_v2(id),
  PRIMARY KEY (owner_user_id, alias_norm)
);

CREATE TABLE settlements_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL DEFAULT 0,
  person_id INTEGER NOT NULL REFERENCES people_v2(id),
  month TEXT,
  net INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('issued', 'paid', 'void')),
  created_at TEXT NOT NULL,
  paid_at TEXT
);

CREATE TABLE entries_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL DEFAULT 0,
  person_id INTEGER NOT NULL REFERENCES people_v2(id),
  kind TEXT NOT NULL CHECK(kind IN ('lend', 'borrow', 'payment_in', 'payment_out')),
  amount INTEGER NOT NULL CHECK(amount > 0),
  note TEXT NOT NULL DEFAULT '',
  entry_date TEXT NOT NULL,
  photo_file_id TEXT,
  source_update_id INTEGER,
  settlement_id INTEGER REFERENCES settlements_v2(id),
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  external_id TEXT
);

CREATE TABLE settlement_entries_v2 (
  settlement_id INTEGER NOT NULL REFERENCES settlements_v2(id),
  entry_id INTEGER NOT NULL REFERENCES entries_v2(id),
  PRIMARY KEY (settlement_id, entry_id)
);

-- 2. Copy all existing rows intact (owner_user_id=0 is claimed automatically by admin on first request)
INSERT INTO people_v2 (id, owner_user_id, name, name_norm)
  SELECT id, 0, name, name_norm FROM people;

INSERT INTO aliases_v2 (owner_user_id, alias_norm, person_id)
  SELECT 0, alias_norm, person_id FROM aliases;

INSERT INTO settlements_v2 (id, owner_user_id, person_id, month, net, status, created_at, paid_at)
  SELECT id, 0, person_id, month, net, status, created_at, paid_at FROM settlements;

INSERT INTO entries_v2 (id, owner_user_id, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id, settlement_id, deleted_at, created_at, external_id)
  SELECT id, 0, person_id, kind, amount, note, entry_date, photo_file_id, source_update_id, settlement_id, deleted_at, created_at, external_id FROM entries;

INSERT INTO settlement_entries_v2 (settlement_id, entry_id)
  SELECT settlement_id, entry_id FROM settlement_entries;

-- 3. Drop old tables in strict child-first order (zero FK constraint failures)
DROP TABLE settlement_entries;
DROP TABLE entries;
DROP TABLE settlements;
DROP TABLE aliases;
DROP TABLE people;

-- 4. Rename new tables into place (SQLite rewrites internal REFERENCES automatically)
ALTER TABLE people_v2 RENAME TO people;
ALTER TABLE aliases_v2 RENAME TO aliases;
ALTER TABLE settlements_v2 RENAME TO settlements;
ALTER TABLE entries_v2 RENAME TO entries;
ALTER TABLE settlement_entries_v2 RENAME TO settlement_entries;

-- 5. Add owner_user_id to drafts
ALTER TABLE drafts ADD COLUMN owner_user_id INTEGER NOT NULL DEFAULT 0;

-- 6. Recreate indexes optimized for per-owner isolation
CREATE INDEX IF NOT EXISTS idx_people_owner
  ON people(owner_user_id, name);

CREATE INDEX IF NOT EXISTS idx_entries_owner_person_settlement_date
  ON entries(owner_user_id, person_id, settlement_id, entry_date);

CREATE INDEX IF NOT EXISTS idx_entries_owner_deleted_created
  ON entries(owner_user_id, deleted_at, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_owner_external_id
  ON entries(owner_user_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_settlements_owner_status
  ON settlements(owner_user_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_drafts_owner_expires
  ON drafts(owner_user_id, expires_at);
