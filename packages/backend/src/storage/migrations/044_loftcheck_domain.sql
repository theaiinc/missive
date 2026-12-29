-- Missive hosts loftcheck.com too (Email Routing sends hey@loftcheck.com to
-- the missive Worker; there is no catch-all), so it can hold Loftcheck's
-- support inbox as a group.
INSERT INTO domains (name) VALUES ('loftcheck.com') ON CONFLICT (name) DO NOTHING;
