-- Phase 1 Core Schema: people, aliases, entries, settlements, settlement_entries, drafts

CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS aliases (
  alias_norm TEXT PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id)
);

CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL REFERENCES people(id),
  month TEXT,
  net INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('issued', 'paid', 'void')),
  created_at TEXT NOT NULL,
  paid_at TEXT
);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_id INTEGER NOT NULL REFERENCES people(id),
  kind TEXT NOT NULL CHECK(kind IN ('lend', 'borrow', 'payment_in', 'payment_out')),
  amount INTEGER NOT NULL CHECK(amount > 0),
  note TEXT NOT NULL DEFAULT '',
  entry_date TEXT NOT NULL,
  photo_file_id TEXT,
  source_update_id INTEGER,
  settlement_id INTEGER REFERENCES settlements(id),
  deleted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settlement_entries (
  settlement_id INTEGER NOT NULL REFERENCES settlements(id),
  entry_id INTEGER NOT NULL REFERENCES entries(id),
  PRIMARY KEY (settlement_id, entry_id)
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_person_settlement_date
  ON entries(person_id, settlement_id, entry_date);

CREATE INDEX IF NOT EXISTS idx_entries_deleted_created
  ON entries(deleted_at, created_at);

CREATE INDEX IF NOT EXISTS idx_drafts_expires_at
  ON drafts(expires_at);
