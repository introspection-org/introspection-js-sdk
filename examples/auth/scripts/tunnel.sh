#!/usr/bin/env bash
# `pnpm tunnel`: this app on public HTTPS, which a hosted Control Plane needs to
# fetch its issuers' keys and a hosted sandbox to call its MCP server.
#
# With TUNNEL_DOMAIN (from the environment or .env.local), a domain in your
# Cloudflare account (`cloudflared tunnel login` once), the host is dev-<you>-auth.<domain> on the named tunnel
# dev-<you>-auth, the same every run, so the issuers setup.sh registers keep
# working. Without it, a quick tunnel's host, new each run.
#
# Env:
#   TUNNEL_DOMAIN  a Cloudflare domain for a stable host, such as intro.dev
#   TUNNEL_DEV     <you> in the names (default `whoami`)
#   AUTH_PORT      the local port `pnpm dev` serves (default 3200)
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/tunnel-host.sh

PORT="${AUTH_PORT:-3200}"

say() { echo "[tunnel] $*"; }
fail() {
  echo "[tunnel] $*" >&2
  exit 1
}

command -v cloudflared >/dev/null 2>&1 || fail "install cloudflared first: brew install cloudflared"
lsof -ti "tcp:$PORT" -sTCP:LISTEN >/dev/null 2>&1 || fail "nothing listens on :$PORT: run \`pnpm dev\` first"

PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null || true' EXIT

LOG="$(mktemp "${TMPDIR:-/tmp}/auth-tunnel.XXXXXX")"
if [ -n "$TUNNEL_HOST" ]; then
  # A tunnel name is account-wide and a host routes to one tunnel, so both are per developer.
  NAME="$TUNNEL_NAME"
  HOST="$TUNNEL_HOST"
  cloudflared tunnel info "$NAME" >/dev/null 2>&1 || cloudflared tunnel create "$NAME" >/dev/null ||
    fail "could not create the $NAME tunnel; run \`cloudflared tunnel login\` for $TUNNEL_DOMAIN first"
  cloudflared tunnel route dns --overwrite-dns "$NAME" "$HOST" >/dev/null || fail "could not route $HOST to $NAME"
  CONFIG="$(mktemp "${TMPDIR:-/tmp}/auth-tunnel-config.XXXXXX")"
  printf 'ingress:\n  - hostname: %s\n    service: http://localhost:%s\n  - service: http_status:404\n' \
    "$HOST" "$PORT" >"$CONFIG"
  cloudflared tunnel --no-autoupdate --config "$CONFIG" run "$NAME" >"$LOG" 2>&1 &
  PIDS+=($!)
else
  cloudflared tunnel --no-autoupdate --url "http://localhost:$PORT" >"$LOG" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 60); do
    HOST="$(grep -oE '[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1 || true)"
    [ -n "$HOST" ] && break
    sleep 1
  done
  [ -n "${HOST:-}" ] || fail "the tunnel did not start; its log: $LOG"
fi

# A new tunnel or DNS route answers a few seconds after it starts.
for _ in $(seq 45); do
  curl -fsS -m 10 -o /dev/null "https://$HOST/api/enterprise/.well-known/jwks.json" 2>/dev/null && break
  sleep 2
done
curl -fsS -m 10 -o /dev/null "https://$HOST/api/enterprise/.well-known/jwks.json" ||
  fail "https://$HOST does not answer; its log: $LOG"

say "https://$HOST serves this app"
if [ -n "$TUNNEL_HOST" ]; then
  say "set up against it: TUNNEL_DOMAIN=$TUNNEL_DOMAIN scripts/setup.sh --force"
else
  say "set up against it: scripts/setup.sh --force --platform-issuer https://$HOST/api/workload"
fi
wait
