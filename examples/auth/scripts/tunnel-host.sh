# Sourced by setup.sh and tunnel.sh, so both name the same host. With
# TUNNEL_DOMAIN (from the environment, else .env.local), the named tunnel
# dev-<TUNNEL_DEV or you>-auth on it; otherwise the host the running
# `pnpm tunnel` recorded in .tunnel-host. TUNNEL_HOST is empty without either.
TUNNEL_HOST_FILE=.tunnel-host
TUNNEL_DOMAIN="${TUNNEL_DOMAIN:-$( [ -f .env.local ] && sed -n 's/^TUNNEL_DOMAIN=//p' .env.local | tail -n 1)}"
TUNNEL_NAME="dev-$(printf '%s' "${TUNNEL_DEV:-$(whoami)}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')-auth"
if [ -n "$TUNNEL_DOMAIN" ]; then
  TUNNEL_HOST="$TUNNEL_NAME.$TUNNEL_DOMAIN"
else
  TUNNEL_HOST="$( [ -f "$TUNNEL_HOST_FILE" ] && cat "$TUNNEL_HOST_FILE")"
fi
