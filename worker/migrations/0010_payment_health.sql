-- Payment health: a backup for a missed webhook, and what the admin page
-- shows about payments.
--
-- ops_state: the last time something happened, one row per kind
--   (webhook_ok = the last webhook that verified; purchase_linked = the last
--   purchase that reached its account, and how). Read by /admin.
-- link_problems: one row per payment Dodo took that reached no account, with
--   the reason, until it is linked. Listed on /admin until the owner presses
--   Dismiss (dismissed_at), and still shown beside the payment after that.
-- checkouts.checked_at: when the backup last asked Dodo about an open
--   checkout, so it asks at most every 30 seconds while the buyer waits and
--   rarely after that.
--
-- The tables and the index come first and the column last: a second run creates nothing
-- new and stops at "duplicate column name", changing nothing.

CREATE TABLE IF NOT EXISTS ops_state (
  key    TEXT PRIMARY KEY,
  at     INTEGER NOT NULL,
  detail TEXT,
  n      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS link_problems (
  payment_id TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  detail       TEXT,
  at           INTEGER NOT NULL,
  dismissed_at INTEGER
);

-- The backup check looks up an account's open checkouts on every popup open
-- and panel poll; without this it reads the whole table each time.
CREATE INDEX IF NOT EXISTS idx_checkouts_uid ON checkouts(uid, created_at);

ALTER TABLE checkouts ADD COLUMN checked_at INTEGER;
