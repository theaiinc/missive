-- 'admin': a token for the admin command line and MCP server
-- (packages/admin-cli). It reaches only the hosted-domain and group routes of
-- the admin API (auth/auth.middleware.ts adminTokenAllowed), and only while its
-- owner is still an admin: every request rechecks their Aegis admin rights and
-- the same organization limits as the console (admin.controller.ts coversDomain).
-- Only minted from the loopback grant page with scope=admin, by a signed-in admin.
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_scope_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_scope_check CHECK (scope IN ('full', 'read', 'send', 'admin'));
