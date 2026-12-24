-- Missive hosts arionauto.net too (Email Routing sends shop@arionauto.net to
-- the missive Worker; there is no catch-all), so it can hold the shop's
-- shared inbox as a group.
INSERT INTO domains (name) VALUES ('arionauto.net') ON CONFLICT (name) DO NOTHING;
