-- A claim records what its request charged, so that a read which dies before
-- it can answer or refund (the extension stopped waiting, Cloudflare stopped
-- the request) gets its credits back from refundDeadClaims instead of being
-- deleted a day later with them still spent.
--
-- charge_req is the request id. A paid refund goes to Dodo under the same
-- idempotency key the request itself uses, and a free one is applied in the
-- same batch that deletes the claim, so either way it lands exactly once.
-- charge_month is the month free credits came from; it is null for paid ones.
-- The Dodo customer is not copied here: it is read from links when needed.
--
-- Apply before deploying the Worker that writes these columns. The Worker
-- before it ignores them, so applying early is safe. Running it twice stops
-- at "duplicate column name" and changes nothing.
ALTER TABLE unlocks ADD COLUMN charge_source TEXT;
ALTER TABLE unlocks ADD COLUMN charge_n INTEGER;
ALTER TABLE unlocks ADD COLUMN charge_req TEXT;
ALTER TABLE unlocks ADD COLUMN charge_month TEXT;
