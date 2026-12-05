-- Social inbox, Phase 2 (Messenger: Facebook Page DMs).
--
-- A DM thread (social_threads.kind = 'dm') is one person talking to one Page,
-- keyed "<page id>:<PSID>". The 24 h / 7 d reply window already reads
-- last_inbound_at (040). This adds when the person last read the
-- conversation (Messenger's message_reads webhook: everything the Page sent
-- up to that time was seen), so the thread can show "Seen".
ALTER TABLE social_threads ADD COLUMN IF NOT EXISTS peer_read_at TIMESTAMPTZ;
