#!/usr/bin/env bash
# Print a link that signs one browser in to the app, once, within 15 minutes. Run on the host running Chief of Staff.
#   bash scripts/sign-in-link.sh you@example.com
# For when Google/GitHub sign-in is not set up or not working. It works for any address, including one that is
# not in ALLOWED_EMAILS, so only run it for people you mean to let in. The key it uses never leaves this machine.
set -euo pipefail
email="${1:?usage: sign-in-link.sh <email>}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/../.env}"
val() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]*#.*$//; s/^["'"'"']|["'"'"']$//g'; }
port="$(val PORT || true)"
port="${port:-8787}"
key="$(printf 'owner-login' | openssl dgst -sha256 -hmac "$(val SESSION_SECRET)" -r | cut -d' ' -f1)"
curl --noproxy '*' -fsS -X POST "http://127.0.0.1:${port}/api/auth/owner" \
  -H "authorization: Bearer $key" -H 'content-type: application/json' \
  -d "{\"email\":\"$email\",\"link\":true}" | sed -E 's/.*"url":"([^"]+)".*/\1/'
echo
