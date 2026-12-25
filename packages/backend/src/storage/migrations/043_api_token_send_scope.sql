-- 'send': what a 'read' token may do, and sending a new email to one person
-- from its owner's own addresses (auth/auth.middleware.ts sendTokenAllowed,
-- mailbox.controller.ts). Only for apps in GRANT_CLIENTS that ask for it on
-- the grant page (Scents, to send outreach a person approved there).
ALTER TABLE api_tokens DROP CONSTRAINT IF EXISTS api_tokens_scope_check;
ALTER TABLE api_tokens ADD CONSTRAINT api_tokens_scope_check CHECK (scope IN ('full', 'read', 'send'));
