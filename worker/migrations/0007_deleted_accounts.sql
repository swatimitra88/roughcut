-- A deletion request has to outlast the session tokens minted before it: they
-- are stateless, valid for 60 days, and identify() writes the account row back
-- on every verified request. A tombstone makes a deleted uid anonymous from the
-- next request on.
--
-- It holds a SHA-256 of the Google sub, never the sub itself, so the deleted ID
-- is genuinely gone; maintenance() prunes rows after 60 days, when no earlier
-- token can still verify. A fresh Google sign-in lifts the tombstone
-- (handleAuthSession): it blocks old tokens, not the person.
-- scripts/delete-account.sh inserts it as it deletes the rows.
CREATE TABLE IF NOT EXISTS deleted_accounts (
  uid_hash   TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);
