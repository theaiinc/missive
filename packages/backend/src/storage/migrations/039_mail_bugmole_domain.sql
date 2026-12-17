-- Missive hosts mail.bugmole.com addresses as well as bugmole.com's (Email Routing sends both to the missive Worker),
-- so it can hold groups like marketing@mail.bugmole.com. They belong to the Bugmole organization.
INSERT INTO domains (name) VALUES ('mail.bugmole.com') ON CONFLICT (name) DO NOTHING;
