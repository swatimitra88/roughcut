-- An entitlement belongs to a Google account rather than to a browser.
--
-- Before this, what someone bought lived against a per-browser install id, and
-- the only way to use it on a second computer was to paste a license key from
-- the receipt email. Reinstalling Chrome destroyed the purchase outright.
--
-- The free tier is unchanged: it stays keyed to the anonymous install id and
-- needs no sign-in, so nothing is asked of anyone before they have seen the
-- product work.
--
-- Applied with links, purchases and checkouts all empty, so the tables are
-- rebuilt rather than migrated. DROP TABLE takes that table's indexes with it,
-- which is what allows idx_links_customer to be recreated below as UNIQUE.

-- The account itself. Written on every verified request, so there is a record
-- to answer a deletion request against.
CREATE TABLE IF NOT EXISTS accounts (
  uid          TEXT PRIMARY KEY,   -- Google's "sub": stable even if the address changes
  email        TEXT,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

-- Which Dodo customer an account's credits live in.
--
-- customer_id is UNIQUE: two accounts pointing at one Dodo customer would be
-- two people spending the same balance, and a Dodo credit balance cannot be
-- split back apart afterwards.
DROP TABLE IF EXISTS links;
CREATE TABLE links (
  uid         TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL UNIQUE,
  source      TEXT,
  created_at  INTEGER NOT NULL
);

-- Payments that came through our own checkout sessions, keyed to the account
-- they were bought by. Read when re-attaching a customer by hand, so that a
-- repair is validated against a real payment instead of being an arbitrary
-- account-to-customer write.
DROP TABLE IF EXISTS purchases;
CREATE TABLE purchases (
  payment_id      TEXT PRIMARY KEY,
  subscription_id TEXT,
  customer_id     TEXT NOT NULL,
  uid             TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchases_sub ON purchases(subscription_id);
CREATE INDEX IF NOT EXISTS idx_purchases_uid ON purchases(uid);

-- A checkout still records the install that opened it, because the per-browser
-- rate limit and the "payment didn't go through" notice both need it. The
-- account is what the payment gets linked to.
ALTER TABLE checkouts ADD COLUMN uid TEXT;

-- Unlocks are owned by either an account or an anonymous install, so the owner
-- string carries which. Existing rows predate the prefix and are all installs.
UPDATE unlocks SET owner = 'i:' || owner
 WHERE owner NOT LIKE 'i:%' AND owner NOT LIKE 'u:%';
