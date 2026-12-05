-- Shared team inboxes and the social inbox foundations (Phase 0).
--
-- A team inbox belongs to a mail group: every member of the group sees one
-- shared copy of each item (a social comment, a DM), with who it's assigned
-- to and who replied. Not a copy per member.
--
-- The team is an owner principal like a user. Its id is a row in users
-- (kind = 'team') so every owner_id foreign key keeps working; its logical
-- name is 'team:<id>', which is also its encryption scope (data-cipher.ts).
--
-- Visibility. A request runs with app.user_id (the person) and, only inside
-- runAsTeam (request-context.ts), app.team_id (the team it acts for). A row is
-- visible when its owner is app.user_id, or when its owner is app.team_id AND
-- the person is in that team's group (missive_team_member, SECURITY DEFINER so
-- the policy doesn't recurse into RLS-protected tables). Team rows therefore
-- never leak into personal queries (the inbox, search), which would also try
-- to open them with the person's key. Server-side ingest with no person runs
-- as the team principal itself (app.user_id = the team's id).

-- ── Team principals ──
ALTER TABLE users ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'person';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_kind_check;
ALTER TABLE users ADD CONSTRAINT users_kind_check CHECK (kind IN ('person', 'team'));

CREATE TABLE IF NOT EXISTS team_inboxes (
    id          UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    group_id    UUID NOT NULL REFERENCES mail_groups(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS team_inboxes_group ON team_inboxes (group_id);
GRANT SELECT ON team_inboxes TO missive_app;

-- Creates a team inbox and its principal row. Server (owner-role) code only:
-- not granted to missive_app. The principal's email is a placeholder that is
-- never an address, and its blind index is set so the identity backfill
-- (encryption-backfill.service.ts) leaves it alone.
CREATE OR REPLACE FUNCTION create_team_inbox(p_group_id UUID, p_name TEXT) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE tid UUID := gen_random_uuid();
BEGIN
  INSERT INTO users (id, email, email_bidx, name, kind)
  VALUES (tid, 'team:' || tid, 'team:' || tid, NULL, 'team');
  INSERT INTO team_inboxes (id, group_id, name) VALUES (tid, p_group_id, p_name);
  RETURN tid;
END $$;
REVOKE ALL ON FUNCTION create_team_inbox(UUID, TEXT) FROM PUBLIC;

-- Is the person in app.user_id a member of team `team`'s group?
CREATE OR REPLACE FUNCTION missive_team_member(team UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
      FROM team_inboxes t
      JOIN mail_group_members m ON m.group_id = t.group_id
     WHERE t.id = team
       AND m.user_id = NULLIF(current_setting('app.user_id', true), '')::uuid
  )
$$;
REVOKE ALL ON FUNCTION missive_team_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION missive_team_member(UUID) TO missive_app;

-- ── Team-aware row-level security on the data tables ──
-- New rows default to the team inside runAsTeam, otherwise to the person.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['connectors','threads','missives','attachments','folders'] LOOP
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN owner_id SET DEFAULT COALESCE(NULLIF(current_setting(''app.team_id'', true), ''''), NULLIF(current_setting(''app.user_id'', true), ''''))::uuid',
      t);
    EXECUTE format('DROP POLICY IF EXISTS owner_only ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS owner_or_team ON %I', t);
    EXECUTE format(
      'CREATE POLICY owner_or_team ON %I
         USING (owner_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid
                OR (owner_id = NULLIF(current_setting(''app.team_id'', true), '''')::uuid AND missive_team_member(owner_id)))
         WITH CHECK (owner_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid
                OR (owner_id = NULLIF(current_setting(''app.team_id'', true), '''')::uuid AND missive_team_member(owner_id)))',
      t);
  END LOOP;
END $$;

-- ── Team state on threads ──
-- Who sent an outbound message, for "replied by" in a shared inbox.
ALTER TABLE missives ADD COLUMN IF NOT EXISTS sent_by_user UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS thread_assignments (
    owner_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                 DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    thread_id    TEXT NOT NULL,
    assignee_id  UUID REFERENCES users(id) ON DELETE SET NULL,
    assigned_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    assigned_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, thread_id)
);
CREATE INDEX IF NOT EXISTS thread_assignments_assignee ON thread_assignments (owner_id, assignee_id);

-- Internal notes on a thread; the body is sealed for the team (aad "thread_notes.body").
CREATE TABLE IF NOT EXISTS thread_notes (
    id           UUID NOT NULL DEFAULT gen_random_uuid(),
    owner_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                 DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    thread_id    TEXT NOT NULL,
    author_id    UUID REFERENCES users(id) ON DELETE SET NULL,
    body_sealed  TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS thread_notes_thread ON thread_notes (owner_id, thread_id, created_at);

-- ── Social accounts: which team a platform account (Page, IG user, channel, org) files into ──
-- Unique (platform, external_id) is how a webhook's entry[].id finds its team:
-- that lookup (PostgresService.systemQuery) is the only one without a user,
-- so RLS here is not FORCEd. Credentials stay in connectors.credentials.
CREATE TABLE IF NOT EXISTS social_accounts (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                        DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    platform            TEXT NOT NULL CHECK (platform IN ('facebook', 'messenger', 'instagram', 'youtube', 'linkedin', 'tiktok')),
    external_id         TEXT NOT NULL,
    display_name        TEXT,
    connector_id        TEXT,
    status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_reauth', 'disabled')),
    subscribed_at       TIMESTAMPTZ,
    webhook_expires_at  TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (platform, external_id)
);
CREATE INDEX IF NOT EXISTS social_accounts_owner ON social_accounts (owner_id);

-- ── Outbound social actions, retried with backoff like webhook_deliveries ──
-- pending → sent | failed | blocked (a policy refusal: window closed, comment
-- deleted, user blocked the Page; never retried).
CREATE TABLE IF NOT EXISTS social_outbox (
    id               UUID NOT NULL DEFAULT gen_random_uuid(),
    owner_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                     DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    social_account_id UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
    thread_id        TEXT,
    kind             TEXT NOT NULL CHECK (kind IN ('reply', 'comment', 'private_reply', 'dm', 'hide', 'delete', 'like')),
    payload_sealed   TEXT NOT NULL,
    idempotency_key  TEXT NOT NULL UNIQUE,
    state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'failed', 'blocked')),
    platform_id      TEXT,
    error_code       TEXT,
    last_error       TEXT,
    attempts         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_until     TIMESTAMPTZ,
    created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    sent_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, id)
);
CREATE INDEX IF NOT EXISTS social_outbox_due ON social_outbox (owner_id, next_attempt_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS social_outbox_platform_id ON social_outbox (owner_id, platform_id) WHERE platform_id IS NOT NULL;

-- ── Webhook deliveries already handled (short TTL; message dedupe is the unique keys) ──
CREATE TABLE IF NOT EXISTS social_events_seen (
    owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
                DEFAULT COALESCE(NULLIF(current_setting('app.team_id', true), ''), NULLIF(current_setting('app.user_id', true), ''))::uuid,
    platform    TEXT NOT NULL,
    event_key   TEXT NOT NULL,
    seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, platform, event_key)
);
CREATE INDEX IF NOT EXISTS social_events_seen_at ON social_events_seen (owner_id, seen_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON thread_assignments, thread_notes, social_accounts, social_outbox, social_events_seen TO missive_app;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['thread_assignments','thread_notes','social_accounts','social_outbox','social_events_seen'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    -- social_accounts is read without a user for routing (see above).
    IF t <> 'social_accounts' THEN
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS owner_or_team ON %I', t);
    EXECUTE format(
      'CREATE POLICY owner_or_team ON %I
         USING (owner_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid
                OR (owner_id = NULLIF(current_setting(''app.team_id'', true), '''')::uuid AND missive_team_member(owner_id)))
         WITH CHECK (owner_id = NULLIF(current_setting(''app.user_id'', true), '''')::uuid
                OR (owner_id = NULLIF(current_setting(''app.team_id'', true), '''')::uuid AND missive_team_member(owner_id)))',
      t);
  END LOOP;
END $$;
