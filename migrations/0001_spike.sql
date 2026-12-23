-- Phase 0 Spike: minimal table for webhook update deduplication and D1 connectivity verification.
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL
);
