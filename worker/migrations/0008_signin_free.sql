-- Free videos need a Google account from here on, and are counted per account
-- (free:u:<uid>:<month>). Before this they were counted per browser install
-- (free:<install hash>:<month>), and each free video also drew on an allowance
-- shared by everyone on one network (ip:<hash of the IPv4 address or IPv6
-- /64>:<month>). The Worker reads neither key any more. maintenance() would
-- prune them about two months after their last update anyway; deleting them
-- now means no network hash is kept once the privacy policy stops mentioning
-- one.
--
-- Unlocks owned by an install (owner i:<install hash>) are videos a browser
-- opened without signing in. Signed-out calls can no longer analyze anything,
-- so these rows are reachable only through the one-time carry-over at sign-in
-- (handleAuthSession), and on a shared browser that would give the first
-- account to sign in what someone else had opened. Saved summaries live in the
-- extension itself, so nobody loses one; at worst reopening one of these videos
-- costs a credit again.
--
-- A one-off cleanup that is safe to run again: each statement matches only the
-- old key shapes, which nothing creates any more. An install hash is 32 hex
-- characters, so an old free count key can never begin free:u:.
DELETE FROM usage   WHERE key LIKE 'ip:%';
DELETE FROM usage   WHERE key LIKE 'free:%' AND key NOT LIKE 'free:u:%';
DELETE FROM unlocks WHERE owner LIKE 'i:%';
-- Combine refund counters a signed-out install earned under the old Worker.
DELETE FROM usage   WHERE key LIKE 'synthfail:i:%';
