CREATE TABLE IF NOT EXISTS usage (
  key        TEXT PRIMARY KEY,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_spend (
  day   TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_usage_updated ON usage(updated_at);

-- Cache hits cost nothing but are the key economic signal: the ratio of hits to
-- calls is what decides whether the free tier is affordable at scale.
ALTER TABLE daily_spend ADD COLUMN hits INTEGER NOT NULL DEFAULT 0;
