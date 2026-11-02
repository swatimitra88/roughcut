-- Proof that a video's analysis has been written to the cache, readable the
-- instant it is committed.
--
-- KV reads are eventually consistent. A request that arrives a second behind
-- the one that produced a video sees no payload and no in-flight mark, so it
-- pays Gemini again for an answer that already exists. D1 is strongly
-- consistent, so it is the authority on whether the answer exists and the
-- cache only has to catch up.
--
-- Only the recent past matters: past the propagation window, cache
-- propagation is long finished and the cache's own answer is the truth. The
-- cron trigger drops rows after a day.
CREATE TABLE IF NOT EXISTS analyses (
  cache_key  TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analyses_age ON analyses(created_at);
