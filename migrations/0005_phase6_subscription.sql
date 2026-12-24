-- Phase 6: 30-day free trial, monthly subscription tracking, unlimited AI quota,
-- and Admin-configurable subscription settings.

ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'trial';
ALTER TABLE users ADD COLUMN expires_at TEXT;
ALTER TABLE users ADD COLUMN last_reminder_date TEXT;

-- Remove hard 50/day cap (0 = unlimited; ai_usage still tracks per-day/month counts)
UPDATE users SET daily_ai_limit = 0;

-- Admin is lifetime (never expires)
UPDATE users SET plan = 'lifetime', expires_at = NULL WHERE role = 'admin';

-- Grant existing active non-admin members 30 free days if not yet set
UPDATE users
   SET plan = 'trial',
       expires_at = date('now', '+7 hours', '+30 days')
 WHERE role != 'admin'
   AND status = 'active'
   AND expires_at IS NULL;

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO app_settings (key, value, updated_at)
VALUES ('subscription_fee_vnd', '19000', datetime('now'));

INSERT OR IGNORE INTO app_settings (key, value, updated_at)
VALUES ('subscription_days', '30', datetime('now'));
