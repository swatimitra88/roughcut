-- Paid credits live in Dodo. These tables only record who is who, so a
-- browser install can spend the credits its owner bought.

-- One row per install that has paid or entered a license key. `install` is a
-- salted hash, never the raw id, because the raw id can now spend money.
CREATE TABLE IF NOT EXISTS links (
  install     TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  source      TEXT NOT NULL,
  instance_id TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_links_customer ON links(customer_id);

-- A checkout carries a random nonce through Dodo instead of the install id.
-- The webhook turns the nonce back into an install.
CREATE TABLE IF NOT EXISTS checkouts (
  nonce      TEXT PRIMARY KEY,
  install    TEXT NOT NULL,
  plan       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Display only. Credits, not this row, decide whether a request is served.
CREATE TABLE IF NOT EXISTS customers (
  customer_id     TEXT PRIMARY KEY,
  plan            TEXT,
  subscription_id TEXT,
  status          TEXT,
  renews_at       TEXT,
  updated_at      INTEGER NOT NULL
);

-- A video someone has already paid for opens again for free.
CREATE TABLE IF NOT EXISTS unlocks (
  owner      TEXT NOT NULL,
  video_id   TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner, video_id)
);

ALTER TABLE daily_spend ADD COLUMN free_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE daily_spend ADD COLUMN paid_credits INTEGER NOT NULL DEFAULT 0;
