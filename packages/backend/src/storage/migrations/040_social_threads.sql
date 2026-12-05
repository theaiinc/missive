-- Social inbox, Phase 1 (Facebook Page comments; reused by every later platform).
--
-- social_threads: what a social thread is beyond the generic threads row. One
-- per top-level comment (kind 'comment') or per conversation with one person
-- (kind 'dm', Phase 2). It names the connected account and the post, so the
-- inbox can group account → post → thread, and keeps what the reply rules need:
-- when the other side last wrote (the Messenger 24 h / 7 d window), whether
-- the one allowed private reply was used, and the team's open/done state.
--
-- Team-owned like threads and missives: owner_id defaults to the team inside
-- runAsTeam, row-level security as in 039. post_excerpt and author_name are
-- sealed for the team (content-crypto.ts, ENCRYPTED_COLUMNS).

CREATE TABLE IF NOT EXISTS social_threads (
    owner_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                        DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    id                  TEXT NOT NULL,
    account_id          UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
    platform            TEXT NOT NULL,
    kind                TEXT NOT NULL CHECK (kind IN ('comment', 'dm')),
    -- The post (or video) a comment thread is under; NULL for DMs.
    post_id             TEXT,
    post_url            TEXT,
    post_excerpt        TEXT,
    -- The person on the other side (commenter, or the DM's PSID/IGSID).
    author_external_id  TEXT,
    author_name         TEXT,
    last_inbound_at     TIMESTAMPTZ,
    last_outbound_at    TIMESTAMPTZ,
    private_reply_at    TIMESTAMPTZ,
    status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
    -- Comments in the thread hidden or liked as the account (platform message ids).
    hidden_ids          TEXT[] NOT NULL DEFAULT '{}',
    liked_ids           TEXT[] NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS social_threads_inbox ON social_threads (owner_id, account_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS social_threads_post ON social_threads (owner_id, account_id, post_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON social_threads TO missive_app;
ALTER TABLE social_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_threads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS owner_or_team ON social_threads;
CREATE POLICY owner_or_team ON social_threads
  USING (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid
         OR (owner_id = NULLIF(current_setting('app.team_id', true), '')::uuid AND missive_team_member(owner_id)))
  WITH CHECK (owner_id = NULLIF(current_setting('app.user_id', true), '')::uuid
         OR (owner_id = NULLIF(current_setting('app.team_id', true), '')::uuid AND missive_team_member(owner_id)));

-- Reconciliation ("since cursor" polls that catch missed webhooks) and backfill state.
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS cursor_at TIMESTAMPTZ;
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS backfilled_at TIMESTAMPTZ;
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS last_error TEXT;
-- Per-platform state that isn't secret (YouTube quota day, LinkedIn subscription id, ...).
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS state JSONB NOT NULL DEFAULT '{}'::jsonb;
