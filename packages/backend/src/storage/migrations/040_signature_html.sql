-- A signature can carry links and formatting (a "Pick a time HERE" link, a
-- bold name). `html` holds it, cleaned to what a message can carry
-- (message-html.ts sanitizeHtml) and encrypted like `text`; `text` stays its
-- plain-text form. Signatures saved before this have no html.
ALTER TABLE signatures ADD COLUMN IF NOT EXISTS html TEXT;
