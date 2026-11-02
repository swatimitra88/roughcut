-- When Dodo reports a checkout failed, the extension says so instead of
-- waiting on "Confirming payment…", and the failed session is never reused.
ALTER TABLE checkouts ADD COLUMN failed_at INTEGER;
