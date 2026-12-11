# Sourced by setup.sh and tunnel.sh, so both name the same host: TUNNEL_DOMAIN
# from the environment, else from .env.local, and the named tunnel
# dev-<TUNNEL_DEV or you>-auth on it. Empty TUNNEL_HOST without a domain.
TUNNEL_DOMAIN="${TUNNEL_DOMAIN:-$( [ -f .env.local ] && sed -n 's/^TUNNEL_DOMAIN=//p' .env.local | tail -n 1)}"
TUNNEL_NAME="dev-$(printf '%s' "${TUNNEL_DEV:-$(whoami)}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')-auth"
TUNNEL_HOST="${TUNNEL_DOMAIN:+$TUNNEL_NAME.$TUNNEL_DOMAIN}"
