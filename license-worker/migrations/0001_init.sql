-- Clipso license database (Cloudflare D1 / SQLite).
-- Same tables and columns as backend/schema.sql (PostgreSQL), translated:
-- SERIAL -> INTEGER PRIMARY KEY, TIMESTAMPTZ -> ISO-8601 TEXT (UTC, from
-- Date.prototype.toISOString), BOOLEAN -> INTEGER 0/1, JSONB -> TEXT.
-- Apply with: npx wrangler d1 migrations apply clipso-licenses --remote

CREATE TABLE IF NOT EXISTS licenses (
    id INTEGER PRIMARY KEY,
    license_key TEXT UNIQUE NOT NULL,
    email TEXT NOT NULL,
    transaction_id TEXT UNIQUE NOT NULL,
    product_id TEXT NOT NULL,
    price_id TEXT NOT NULL,
    license_type TEXT NOT NULL,                 -- 'lifetime', 'annual', 'monthly'
    status TEXT NOT NULL DEFAULT 'active',      -- 'active', 'cancelled', 'expired', 'refunded', 'past_due'
    device_limit INTEGER NOT NULL DEFAULT 3,
    purchased_at TEXT NOT NULL,
    expires_at TEXT,                            -- NULL for lifetime licenses
    last_validated TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    paddle_customer_id TEXT,
    paddle_subscription_id TEXT,                -- NULL for one-time purchases
    custom_data TEXT
);

CREATE INDEX IF NOT EXISTS idx_licenses_email      ON licenses (email);
CREATE INDEX IF NOT EXISTS idx_licenses_status     ON licenses (status);
CREATE INDEX IF NOT EXISTS idx_licenses_paddle_sub ON licenses (paddle_subscription_id);

CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY,
    license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_name TEXT,
    device_model TEXT,
    os_version TEXT,
    app_version TEXT,
    activated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_seen TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deactivated_at TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    ip_address TEXT,
    UNIQUE (license_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_devices_license_active ON devices (license_id, is_active);

CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY,
    event_id TEXT UNIQUE NOT NULL,
    event_type TEXT NOT NULL,
    transaction_id TEXT,
    customer_id TEXT,
    subscription_id TEXT,
    payload TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 0,
    processed_at TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_type ON webhook_events (event_type);

CREATE TABLE IF NOT EXISTS validation_logs (
    id INTEGER PRIMARY KEY,
    license_key TEXT NOT NULL,
    device_id TEXT,
    validation_result TEXT NOT NULL,
    ip_address TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_validation_logs_key     ON validation_logs (license_key);
CREATE INDEX IF NOT EXISTS idx_validation_logs_created ON validation_logs (created_at);
