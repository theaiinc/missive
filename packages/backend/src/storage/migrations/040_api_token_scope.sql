-- What a personal API token may do (auth/api-tokens.ts). 'full': everything
-- its owner's session may, except the session-only routes (every token made
-- before this). 'read': only reading — who you are and your mail, the same
-- GET routes as an Aegis token with missive:read (auth/aegis-bearer.ts) —
-- and revoking itself. Apps connected through the grant page
-- (auth/api-token-grant.ts GRANT_CLIENTS, e.g. Scents) get 'read' tokens.
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('full', 'read'));
