-- A checkout links a browser only when Dodo's payment names the exact
-- session our Worker created, and an unexpired session is reused instead of
-- minting a new one on every click.
ALTER TABLE checkouts ADD COLUMN session_id TEXT;
ALTER TABLE checkouts ADD COLUMN url TEXT;
CREATE INDEX IF NOT EXISTS idx_checkouts_install ON checkouts(install, created_at);

-- Payments that came through our own sessions. A license key is honoured only
-- if it was issued for one of these, so a key bought elsewhere on someone
-- else's email cannot reach their credits.
CREATE TABLE IF NOT EXISTS purchases (
  payment_id      TEXT PRIMARY KEY,
  subscription_id TEXT,
  customer_id     TEXT NOT NULL,
  install         TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_purchases_sub ON purchases(subscription_id);

-- Which key a browser was linked with, as a hash, so pasting the same key
-- again does not spend another of its activations.
ALTER TABLE links ADD COLUMN key_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_links_key ON links(key_hash);

-- A pending row claims a video for its owner before the charge, so two
-- overlapping requests from the same person cannot both pay for it.
ALTER TABLE unlocks ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;

-- Refunds Dodo did not accept straight away, retried by the cron trigger with
-- the same idempotency key until they land.
CREATE TABLE IF NOT EXISTS pending_refunds (
  key         TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  amount      INTEGER NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

-- Paid calls get their own daily budget, so free-tier abuse can use up the
-- free budget but never lock out paying customers.
ALTER TABLE daily_spend ADD COLUMN paid_calls INTEGER NOT NULL DEFAULT 0;

-- Last known balance per customer. Every popup open and tab switch asks for
-- the balance; answering from here keeps those reads off Dodo's per-key rate
-- limit, which debits and refunds also depend on.
CREATE TABLE IF NOT EXISTS balances (
  customer_id TEXT PRIMARY KEY,
  balance     INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
