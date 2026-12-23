-- Phase 4: Add external_id on entries for idempotent v1 CSV imports
ALTER TABLE entries ADD COLUMN external_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_external_id
  ON entries(external_id)
  WHERE external_id IS NOT NULL;
