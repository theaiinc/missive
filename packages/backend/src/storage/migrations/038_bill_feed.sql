-- Bill feed to Bookkeeper (bill-feed.ts): each email of a BILL_FEED_ACCOUNTS
-- account is looked at once. A bill-like one is sent to Bookkeeper's "Bills
-- to review" (retried until it is taken), the rest are only marked as looked
-- at, so they are never decrypted again for this. Nothing of the mail is kept
-- here: only its id and what happened.
CREATE TABLE IF NOT EXISTS bill_feed (
    owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFAULT NULLIF(current_setting('app.user_id', true), '')::uuid,
    missive_id  TEXT NOT NULL,
    -- skipped (not bill-like) | pending (bill-like, not taken yet) | sent | failed (gave up)
    status      TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    sent_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, missive_id)
);
CREATE INDEX IF NOT EXISTS bill_feed_pending ON bill_feed (owner_id) WHERE status = 'pending';

GRANT SELECT, INSERT, UPDATE ON bill_feed TO missive_app;

ALTER TABLE bill_feed ENABLE ROW LEVEL SECURITY;
ALTER TABLE bill_feed FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_only ON bill_feed;
CREATE POLICY owner_only ON bill_feed
  USING (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
