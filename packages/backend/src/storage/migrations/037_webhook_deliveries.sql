-- Rule "webhook" actions: one row per (rule, message), so each message is
-- sent at most once per rule, and a delivery that failed is retried (with
-- backoff) after a restart too. The raw message and the account address are
-- stored encrypted for the owner, and the raw copy is dropped once the
-- delivery is done or given up. Secrets are never stored: the URL's origin
-- names its secret's env var (RULE_WEBHOOK_TARGETS).
CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    owner_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT NULLIF(current_setting('app.user_id', true), '')::uuid,
    rule_id         TEXT NOT NULL,
    missive_id      TEXT NOT NULL,
    url             TEXT NOT NULL,
    account_email   TEXT NOT NULL,
    received_at     TIMESTAMPTZ NOT NULL,
    raw             TEXT,
    -- pending → delivered | failed | cancelled
    status          TEXT NOT NULL DEFAULT 'pending',
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_until    TIMESTAMPTZ,
    last_status     INTEGER,
    last_error      TEXT,
    delivered_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, id),
    UNIQUE (owner_id, rule_id, missive_id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due
  ON webhook_deliveries (owner_id, next_attempt_at) WHERE status = 'pending';

GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO missive_app;

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_only ON webhook_deliveries;
CREATE POLICY owner_only ON webhook_deliveries
  USING (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
