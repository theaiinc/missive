-- Which version of the bill feed's rules looked at an email (bill-feed.ts,
-- BILL_FEED_RULES). Mail skipped under older rules is looked at again, so a
-- mailbox or sender added later is caught back to BILL_FEED_SINCE_DAYS.
ALTER TABLE bill_feed ADD COLUMN IF NOT EXISTS rules INTEGER NOT NULL DEFAULT 1;
