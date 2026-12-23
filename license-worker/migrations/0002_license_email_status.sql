-- Track delivery of the license-key email so a failed send is retried by the
-- scheduled job instead of being lost.
--   email_status: 'pending' (to send or retry), 'sent', 'failed' (gave up),
--                 NULL (no email owed: manual licenses, rows from before this migration)
-- Apply with: npx wrangler d1 migrations apply clipso-licenses --remote

ALTER TABLE licenses ADD COLUMN email_status TEXT;
ALTER TABLE licenses ADD COLUMN email_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE licenses ADD COLUMN email_last_attempt_at TEXT;
ALTER TABLE licenses ADD COLUMN email_sent_at TEXT;
ALTER TABLE licenses ADD COLUMN email_error TEXT;

CREATE INDEX IF NOT EXISTS idx_licenses_email_status ON licenses (email_status);
