#!/usr/bin/env bash
# Deletes one account and everything attached to it, and tombstones a hash of the
# uid so a still-valid session token cannot recreate the row. Run from worker/:
#
#   scripts/delete-account.sh <google-uid>
#
# The uid is Google's "sub". Find it from the email the request came from:
#   npx wrangler d1 execute roughcut --remote --command \
#     "SELECT uid FROM accounts WHERE email = 'person@example.com'"
#
# Requires migrations/0007_deleted_accounts.sql to have been applied once
# (`npm run db:migrate`); otherwise the first statement fails with "no such
# table" and nothing is deleted.
#
# Dodo Payments holds the buyer's name, email and payment records as merchant
# of record, so the request must also go to them with the customer_id this
# prints first. Our privacy policy promises completion within 30 days. The
# person can sign in again afterwards and start fresh; the tombstone blocks
# their old tokens, not them.
#
# Their free-video count goes too, because its key holds the raw uid. Signing
# in again in the same month therefore starts them at 3 free again. Deletion
# is run by hand for one request at a time, so that is not a way to get more.
set -euo pipefail
uid="${1:?usage: delete-account.sh <google-uid>}"
[[ "$uid" =~ ^[0-9]{10,30}$ ]] || { echo "uid must be Google's numeric sub" >&2; exit 1; }
hash=$(printf '%s' "$uid" | shasum -a 256 | cut -d' ' -f1)
now=$(( $(date +%s) * 1000 ))

echo "Dodo customer to request deletion for (empty if they never paid):"
npx wrangler d1 execute roughcut --remote --command "SELECT customer_id FROM links WHERE uid = '$uid'"

npx wrangler d1 execute roughcut --remote --command "
  INSERT OR REPLACE INTO deleted_accounts (uid_hash, deleted_at) VALUES ('$hash', $now);
  DELETE FROM balances  WHERE customer_id IN (SELECT customer_id FROM links WHERE uid = '$uid');
  DELETE FROM customers WHERE customer_id IN (SELECT customer_id FROM links WHERE uid = '$uid');
  DELETE FROM usage     WHERE key LIKE 'synthfail:u:$uid:%';
  DELETE FROM usage     WHERE key LIKE 'free:u:$uid:%';
  DELETE FROM purchases WHERE uid = '$uid';
  DELETE FROM checkouts WHERE uid = '$uid';
  DELETE FROM unlocks   WHERE owner = 'u:$uid';
  DELETE FROM links     WHERE uid = '$uid';
  DELETE FROM accounts  WHERE uid = '$uid';
"
echo "Deleted uid $uid. Now email Dodo with the customer_id above, and reply to the person."
