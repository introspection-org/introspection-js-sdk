#!/usr/bin/env bash
# `pnpm run setup:apps`: create the applications this example needs on the
# stack `introspection login` chose (local or hosted) and write .env.local.
#
#   1. a service_account application and a client secret, which the broker
#      uses in every mode
#   2. a jwks application for the Workload Authorization Grant (/wag),
#      with this app registered as its workload platform
#   3. a jwks application for the ID-JAG mode (/idjag), with this app
#      registered as its enterprise identity provider
#   3a. a spa application for /spa, redirecting to http://localhost:3200/callback
#   4. stable WAG_PLATFORM_PRIVATE_JWK and ENTERPRISE_IDP_PRIVATE_JWK, so a
#      restart keeps the keys the Control Plane has cached
#
# Re-running reuses the applications by name. It refuses to replace an
# existing .env.local without --force; with --force it updates that file in
# place, keeping its other values, its client secret when the service account
# is unchanged, and its signing key.
#
# The Control Plane is the one `introspection login` chose (production unless it
# was given --url). A hosted Control Plane fetches this app's keys and a sandbox
# calls its MCP server, so the app must be on public HTTPS (deployed, or
# `pnpm tunnel`), and the issuers default to the host the running `pnpm tunnel`
# serves; --platform-issuer names another.
# A login to a local stack (`introspection login --url http://localhost:8000`)
# needs no public host.
#
# Options:
#   --platform-issuer URL  WAG_PLATFORM_ISSUER, https://<this app's public
#                          host>/api/workload (default: the `pnpm tunnel` host
#                          against a hosted Control Plane, http://localhost:3200
#                          against a local one).
#                          WAG_AS_ISSUER and ENTERPRISE_IDP_ISSUER take the same
#                          host, at /api/wag and /api/enterprise
#   --project SLUG_OR_ID   the project (default: the one from `introspection login`)
#   --runtime SLUG         INTROSPECTION_RUNTIME, the runtime every mode but /wag runs
#                          (default: the current value, else partner-agent, else
#                          coding-agent, else the
#                          project's only runtime that is not WAG_RUNTIME)
#   --wag-runtime SLUG     WAG_RUNTIME, the runtime /wag runs: its `partner`
#                          MCP binding uses the workload_grant connector (default:
#                          the current value, else wag-partner-agent if the project
#                          has it; unset, /wag runs INTROSPECTION_RUNTIME)
#   --url URL              the Control Plane (default: the one from login, or
#                          INTROSPECTION_API_BASE_URL)
#   --mcp-url URL          MCP_SERVER_URL, the partner MCP a runtime binds
#                          (default: the issuer host's /api/mcp)
#   --cloud-dir DIR        with a local stack, the introspection-cloud checkout (default
#                          ../../../introspection-cloud) whose
#                          generated/emulate/mcp-tls.{crt,key} (make
#                          dev-local-mcp) `pnpm dev` serves /api/mcp with on :3443
#   --supabase             also set up /jwks against your Supabase project, asking for
#                          its URL and publishable key (`pnpm run setup:supabase`);
#                          without it /jwks is skipped
#   --supabase-url URL     your Supabase project's URL, https://<ref>.supabase.co
#   --supabase-key KEY     its publishable key
#   --force                update an existing .env.local
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/tunnel-host.sh

SA_NAME="Auth example service account"
WAG_NAME="Auth example workload platform"
IDJAG_NAME="Auth example enterprise IdP"
SPA_NAME="Auth example SPA"
SUPABASE_NAME="Auth example Supabase"
SUPABASE=
SUPABASE_URL=
SUPABASE_KEY=
ENV_FILE=.env.local
PLATFORM_ISSUER=
PROJECT=
FORCE=
CLOUD_DIR=../../../introspection-cloud
MCP_URL=
RUNTIME_ARG=
WAG_RUNTIME_ARG=
WAG_RUNTIME_DEFAULT=wag-partner-agent

say() { printf '==> %s\n' "$*" >&2; }
fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --platform-issuer) PLATFORM_ISSUER="${2:?--platform-issuer needs a URL}"; shift 2 ;;
    --mcp-url) MCP_URL="${2:?--mcp-url needs a URL}"; shift 2 ;;
    --cloud-dir) CLOUD_DIR="${2:?--cloud-dir needs a directory}"; shift 2 ;;
    --runtime) RUNTIME_ARG="${2:?--runtime needs a slug}"; shift 2 ;;
    --wag-runtime) WAG_RUNTIME_ARG="${2:?--wag-runtime needs a slug}"; shift 2 ;;
    --project | -p) PROJECT="${2:?--project needs a slug or id}"; shift 2 ;;
    --url) export INTROSPECTION_API_BASE_URL="${2:?--url needs a URL}"; shift 2 ;;
    --supabase) SUPABASE=1; shift ;;
    --supabase-url) SUPABASE=1; SUPABASE_URL="${2:?--supabase-url needs a URL}"; shift 2 ;;
    --supabase-key) SUPABASE=1; SUPABASE_KEY="${2:?--supabase-key needs a key}"; shift 2 ;;
    --force | -f) FORCE=1; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) fail "unknown option $1 (see --help)" ;;
  esac
done

command -v introspection >/dev/null 2>&1 ||
  fail "the introspection CLI is not installed: npm install -g @introspection-ai/cli"
command -v jq >/dev/null 2>&1 || fail "jq is not installed (https://jqlang.org/download/)"
command -v node >/dev/null 2>&1 || fail "node is not installed"

if [ -e "$ENV_FILE" ] && [ -z "$FORCE" ]; then
  fail "$ENV_FILE exists; re-run with --force to update it in place"
fi

# `whoami` exits non-zero on an expired session but still prints its JSON.
whoami="$(introspection whoami -o json 2>/dev/null || true)"
[ "$(jq -r '.logged_in // false' <<<"$whoami" 2>/dev/null)" = true ] ||
  fail "not logged in: run \`introspection login\`"
[ "$(jq -r '.session_status // ""' <<<"$whoami")" = active ] ||
  fail "the Introspection session has expired: run \`introspection login\`"

CP_URL="${INTROSPECTION_API_BASE_URL:-$(jq -r '.cp_url' <<<"$whoami")}"
CP_URL="${CP_URL%/}"
case "$CP_URL" in
  http://localhost* | http://127.0.0.1*) LOCAL=1 ;;
  *) LOCAL= ;;
esac
if [ -n "$LOCAL" ]; then
  PLATFORM_ISSUER="${PLATFORM_ISSUER:-http://localhost:3200/api/workload}"
else
  PLATFORM_ISSUER="${PLATFORM_ISSUER:-${TUNNEL_HOST:+https://$TUNNEL_HOST/api/workload}}"
  [[ "$PLATFORM_ISSUER" == https://* ]] ||
    fail "$CP_URL fetches this app's keys, so serve it on public HTTPS: run \`pnpm tunnel\` first, or pass --platform-issuer https://<a public host>/api/workload"
fi
PLATFORM_ISSUER="${PLATFORM_ISSUER%/}"
AS_ISSUER="${PLATFORM_ISSUER%/api/workload}/api/wag"
ENTERPRISE_ISSUER="${PLATFORM_ISSUER%/api/workload}/api/enterprise"
PROJECT="${PROJECT:-$(jq -r '.project_id // empty' <<<"$whoami")}"
[ -n "$PROJECT" ] || fail "the login selected no project: pass --project <slug-or-id>"

DP_URL=
case "$CP_URL" in
  http://localhost:8000 | http://127.0.0.1:8000) DP_URL="${CP_URL%:8000}:8002" ;;
esac
say "Control Plane $CP_URL, project $PROJECT"

apps="$(introspection applications list --project "$PROJECT" -o json)"
find_app() {
  jq -c --arg name "$1" --arg type "$2" \
    '[(if type == "array" then . else .records end)[]
      | select(.name == $name and .application_type == $type and .revoked_at == null)][0] // empty' \
    <<<"$apps"
}
ensure_app() {
  local name="$1" type="$2" cli_type="$3" scopes="${4:-}" app
  app="$(find_app "$name" "$type")"
  if [ -n "$app" ]; then
    say "reusing $type application \"$name\""
    if [ -n "$scopes" ] && ! jq -e --arg s "$scopes" \
      '($s | split(" ")) - (.allowed_scopes // []) | length == 0' <<<"$app" >/dev/null; then
      say "widening \"$name\"'s scope ceiling to: $scopes"
      app="$(introspection applications update "$(jq -r .id <<<"$app")" \
        --allowed-scope "$scopes" -o json)"
    fi
  else
    say "creating $type application \"$name\""
    app="$(introspection applications create --type "$cli_type" --name "$name" \
      --project "$PROJECT" ${scopes:+--allowed-scope "$scopes"} -o json)"
  fi
  printf '%s' "$app"
}

# A value already in .env.local, without the quotes this script writes.
existing() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed "s/^'\(.*\)'\$/\1/"
}

# The broker resolves the runtime through this account for every mode, which
# needs runtimes:read on top of the Agent role's default ceiling.
SA_SCOPES="telemetry:write tasks:read tasks:write tasks:delete files:read files:write conversations:read events:read metrics:read shares:read shares:write runtimes:read"
sa="$(ensure_app "$SA_NAME" service_account service-account "$SA_SCOPES")"
SA_ID="$(jq -r '.id' <<<"$sa")"
SA_CLIENT_ID="$(jq -r '.client_id' <<<"$sa")"
SA_SECRET="$(existing INTROSPECTION_SERVICE_ACCOUNT_CLIENT_SECRET)"
if [ "$(existing INTROSPECTION_SERVICE_ACCOUNT_CLIENT_ID)" != "$SA_CLIENT_ID" ] ||
  [ -z "$SA_SECRET" ] || [[ "$SA_SECRET" == *xxxx* ]]; then
  say "minting a client secret for \"$SA_NAME\""
  SA_SECRET="$(introspection applications secrets create --app "$SA_ID" \
    --name auth-example -o json | jq -r '.secret // empty')"
  [ -n "$SA_SECRET" ] || fail "the CLI returned no secret for application $SA_ID"
fi

wag="$(ensure_app "$WAG_NAME" jwks jwks)"
WAG_ID="$(jq -r '.id' <<<"$wag")"
WAG_CLIENT_ID="$(jq -r '.client_id' <<<"$wag")"
if [ "$(jq -r '.assertion_profile // ""' <<<"$wag")" != typed ]; then
  say "warning: \"$WAG_NAME\" is not a typed application, so the Control Plane will refuse a WAG registration on it; delete it and re-run"
fi

WAG_REGISTERED=
idps="$(introspection applications idps list --app "$WAG_ID" -o json)"
if jq -e --arg iss "$PLATFORM_ISSUER" \
  'any((if type == "array" then . else .records end)[];
       .issuer == $iss and .grant_profile == "wag" and .disabled_at == null)' \
  <<<"$idps" >/dev/null; then
  say "$PLATFORM_ISSUER is already registered as the workload platform"
  WAG_REGISTERED=1
elif grep -q -- '--grant-profile' <<<"$(introspection applications idps create --help 2>/dev/null || true)"; then
  say "registering $PLATFORM_ISSUER as the workload platform"
  introspection applications idps create --app "$WAG_ID" --issuer "$PLATFORM_ISSUER" \
    --grant-profile wag -o json >/dev/null
  WAG_REGISTERED=1
fi

idjag="$(ensure_app "$IDJAG_NAME" jwks jwks)"
IDJAG_ID="$(jq -r '.id' <<<"$idjag")"
IDJAG_CLIENT_ID="$(jq -r '.client_id' <<<"$idjag")"
idps="$(introspection applications idps list --app "$IDJAG_ID" -o json)"
if jq -e --arg iss "$ENTERPRISE_ISSUER" \
  'any((if type == "array" then . else .records end)[];
       .issuer == $iss and (.grant_profile // null) == null and .disabled_at == null)' \
  <<<"$idps" >/dev/null; then
  say "$ENTERPRISE_ISSUER is already registered as the enterprise IdP"
else
  say "registering $ENTERPRISE_ISSUER as the enterprise IdP"
  introspection applications idps create --app "$IDJAG_ID" --issuer "$ENTERPRISE_ISSUER" \
    -o json >/dev/null
fi
# The ID-JAG grant authenticates the application with its client secret.
IDJAG_SECRET="$(existing IDJAG_CLIENT_SECRET)"
if [ "$(existing IDJAG_CLIENT_ID)" != "$IDJAG_CLIENT_ID" ] || [ -z "$IDJAG_SECRET" ]; then
  say "minting a client secret for \"$IDJAG_NAME\""
  IDJAG_SECRET="$(introspection applications secrets create --app "$IDJAG_ID" \
    --name auth-example -o json | jq -r '.secret // empty')"
  [ -n "$IDJAG_SECRET" ] || fail "the CLI returned no secret for application $IDJAG_ID"
fi

# /spa signs people in on Introspection's hosted login and comes back here.
spa="$(find_app "$SPA_NAME" spa)"
if [ -n "$spa" ]; then
  say "reusing spa application \"$SPA_NAME\""
else
  say "creating spa application \"$SPA_NAME\""
  spa="$(introspection applications create --type spa --name "$SPA_NAME" --project "$PROJECT" \
    --redirect-uri http://localhost:3200/callback --allowed-origin http://localhost:3200 -o json)"
fi
SPA_CLIENT_ID="$(jq -r '.client_id' <<<"$spa")"

# /jwks federates your own Supabase project, so it is set up only on request,
# and kept on later runs once it has been.
if [ -z "$SUPABASE" ] && [ -n "$(existing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)" ] &&
  [[ "$(existing NEXT_PUBLIC_SUPABASE_URL)" == http* ]]; then
  SUPABASE=1
fi
if [ -n "$SUPABASE" ]; then
  current_url="$(existing NEXT_PUBLIC_SUPABASE_URL)"
  current_key="$(existing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)"
  [[ "$current_url" == *"<ref>"* ]] && current_url=
  SUPABASE_URL="${SUPABASE_URL:-$current_url}"
  SUPABASE_KEY="${SUPABASE_KEY:-$current_key}"
  if [ -z "$SUPABASE_URL" ] && [ -t 0 ]; then
    read -r -p "Supabase project URL or ref (https://<ref>.supabase.co, Enter to skip): " SUPABASE_URL
  fi
  if [ -n "$SUPABASE_URL" ] && [ -z "$SUPABASE_KEY" ] && [ -t 0 ]; then
    read -r -p "Supabase publishable key: " SUPABASE_KEY
  fi
  SUPABASE_URL="${SUPABASE_URL%/}"
  # Accept the project ref on its own, or a host without its scheme.
  if [[ "$SUPABASE_URL" =~ ^[a-z0-9]{20}$ ]]; then
    SUPABASE_URL="https://$SUPABASE_URL.supabase.co"
  elif [ -n "$SUPABASE_URL" ] && [[ "$SUPABASE_URL" != http*://* ]]; then
    SUPABASE_URL="https://$SUPABASE_URL"
  fi
  if [ -n "$SUPABASE_URL" ] && ! [[ "$SUPABASE_URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
    fail "$SUPABASE_URL is not a Supabase project URL: give https://<ref>.supabase.co or the ref"
  fi
fi
if [ -n "$SUPABASE_URL" ] && [ -n "$SUPABASE_KEY" ]; then
  SUPABASE_ISSUER="$SUPABASE_URL/auth/v1"
  supabase_app="$(ensure_app "$SUPABASE_NAME" jwks jwks)"
  SUPABASE_APP_ID="$(jq -r '.id' <<<"$supabase_app")"
  FEDERATED_CLIENT_ID="$(jq -r '.client_id' <<<"$supabase_app")"
  idps="$(introspection applications idps list --app "$SUPABASE_APP_ID" -o json)"
  # A Supabase access token's audience is `authenticated`, which the
  # token exchange requires the registration to name.
  if jq -e --arg iss "$SUPABASE_ISSUER" \
    'any((if type == "array" then . else .records end)[];
         .issuer == $iss and .idp_provider == "supabase" and .disabled_at == null)' \
    <<<"$idps" >/dev/null; then
    say "$SUPABASE_ISSUER is already registered for /jwks"
  else
    for stale in $(jq -r '(if type == "array" then . else .records end)[]
        | select(.disabled_at == null and .idp_provider != "supabase") | .id' <<<"$idps"); do
      introspection applications idps delete --app "$SUPABASE_APP_ID" --idp "$stale" --yes >/dev/null
    done
    say "registering $SUPABASE_ISSUER for /jwks"
    introspection applications idps create --app "$SUPABASE_APP_ID" --provider supabase \
      --issuer "$SUPABASE_ISSUER" --audience-client-id authenticated -o json >/dev/null
  fi
elif [ -n "$SUPABASE" ]; then
  say "skipping /jwks: no Supabase URL and publishable key"
fi

# The broker resolves both runtimes by slug. WAG_RUNTIME is the one whose
# `partner` binding is the workload-grant connector; INTROSPECTION_RUNTIME serves every
# other mode. A managed runtime such as the Operator runs only in development
# sessions, so neither is ever one.
runtimes="$(introspection runtimes list --project "$PROJECT" -o json |
  jq -r '(if type == "array" then . else .records end)[] | select(.runtime_group_type != "managed") | .slug' | sort -u)"
has_runtime() { grep -qxF -- "$1" <<<"$runtimes"; }

WAG_RUNTIME="${WAG_RUNTIME_ARG:-$(existing WAG_RUNTIME)}"
if [ -z "$WAG_RUNTIME" ] && has_runtime "$WAG_RUNTIME_DEFAULT"; then
  WAG_RUNTIME="$WAG_RUNTIME_DEFAULT"
fi
if [ -n "$WAG_RUNTIME" ] && ! has_runtime "$WAG_RUNTIME"; then
  say "warning: this project has no runtime \"$WAG_RUNTIME\" for WAG_RUNTIME; /wag will fail until it does"
fi

RUNTIME="${RUNTIME_ARG:-$(existing INTROSPECTION_RUNTIME)}"
if [ -z "$RUNTIME_ARG" ] && { [ -z "$RUNTIME" ] || [ "$RUNTIME" = "$WAG_RUNTIME" ] || ! has_runtime "$RUNTIME"; }; then
  others="$(grep -vxF -- "${WAG_RUNTIME:-}" <<<"$runtimes" || true)"
  if has_runtime partner-agent && [ "$WAG_RUNTIME" != partner-agent ]; then
    RUNTIME=partner-agent
  elif has_runtime coding-agent && [ "$WAG_RUNTIME" != coding-agent ]; then
    RUNTIME=coding-agent
  elif [ "$(grep -c . <<<"$others")" = 1 ]; then
    RUNTIME="$others"
  elif [ -n "$RUNTIME" ] && [ "$RUNTIME" != "$WAG_RUNTIME" ]; then
    :
  else
    say "warning: pick INTROSPECTION_RUNTIME with --runtime, one of: $(tr '\n' ' ' <<<"$others")"
    RUNTIME="${RUNTIME:-partner-agent}"
  fi
fi
[ -z "$RUNTIME_ARG" ] && ! has_runtime "$RUNTIME" &&
  say "warning: this project has no runtime \"$RUNTIME\"; set INTROSPECTION_RUNTIME with --runtime"
say "INTROSPECTION_RUNTIME=$RUNTIME, WAG_RUNTIME=${WAG_RUNTIME:-(unset: /wag runs INTROSPECTION_RUNTIME)}"

new_jwk() {
  node --input-type=module -e '
    const { privateKey } = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
    process.stdout.write(JSON.stringify({ kty, crv, x, y, d }));
  '
}
WAG_JWK="$(existing WAG_PLATFORM_PRIVATE_JWK)"
[ -n "$WAG_JWK" ] || WAG_JWK="$(new_jwk)"
IDJAG_JWK="$(existing ENTERPRISE_IDP_PRIVATE_JWK)"
[ -n "$IDJAG_JWK" ] || IDJAG_JWK="$(new_jwk)"

trap 'rm -f "$ENV_FILE.tmp" "$ENV_FILE.tmp.next"' EXIT
umask 077
if [ -f "$ENV_FILE" ]; then cat "$ENV_FILE"; else cat .env.example; fi >"$ENV_FILE.tmp"
# Replaces KEY=… (or a commented `# KEY=`) in place, or appends it.
set_env() {
  KEY="$1" VALUE="$2" awk '
    BEGIN { key = ENVIRON["KEY"]; line = key "=" ENVIRON["VALUE"] }
    !done && ($0 ~ "^" key "=" || $0 ~ "^# *" key "=") { print line; done = 1; next }
    { print }
    END { if (!done) print line }
  ' "$ENV_FILE.tmp" >"$ENV_FILE.tmp.next"
  mv "$ENV_FILE.tmp.next" "$ENV_FILE.tmp"
}
unset_env() {
  KEY="$1" awk '$0 ~ "^" ENVIRON["KEY"] "=" { print "# " $0; next } { print }' \
    "$ENV_FILE.tmp" >"$ENV_FILE.tmp.next"
  mv "$ENV_FILE.tmp.next" "$ENV_FILE.tmp"
}

set_env NEXT_PUBLIC_INTROSPECTION_PROJECT "$PROJECT"
if [ -n "$TUNNEL_DOMAIN" ]; then set_env TUNNEL_DOMAIN "$TUNNEL_DOMAIN"; fi
set_env NEXT_PUBLIC_INTROSPECTION_CP_URL "$CP_URL"
if [ -n "$DP_URL" ]; then set_env INTROSPECTION_DP_URL "$DP_URL"; else unset_env INTROSPECTION_DP_URL; fi
set_env INTROSPECTION_RUNTIME "$RUNTIME"
MCP_TLS_DIR="$CLOUD_DIR/generated/emulate"
if [ -n "$MCP_URL" ]; then
  unset_env MCP_TLS_CERT
  unset_env MCP_TLS_KEY
  set_env MCP_SERVER_URL "$MCP_URL"
elif [ -z "$LOCAL" ]; then
  unset_env MCP_TLS_CERT
  unset_env MCP_TLS_KEY
  set_env MCP_SERVER_URL "${PLATFORM_ISSUER%/api/workload}/api/mcp"
elif [ -f "$MCP_TLS_DIR/mcp-tls.crt" ] && [ -f "$MCP_TLS_DIR/mcp-tls.key" ]; then
  MCP_TLS_DIR="$(cd "$MCP_TLS_DIR" && pwd)"
  set_env MCP_TLS_CERT "$MCP_TLS_DIR/mcp-tls.crt"
  set_env MCP_TLS_KEY "$MCP_TLS_DIR/mcp-tls.key"
  set_env MCP_SERVER_URL "https://host.docker.internal:3443/api/mcp"
  say "pnpm dev serves /api/mcp over TLS on :3443; run \`make dev-local-mcp\` in $CLOUD_DIR so the egress trusts it"
else
  say "no $MCP_TLS_DIR/mcp-tls.crt: run \`make dev-local-mcp\` in introspection-cloud (or pass --cloud-dir) for the partner MCP modes"
fi
if [ -n "$WAG_RUNTIME" ]; then set_env WAG_RUNTIME "$WAG_RUNTIME"; else unset_env WAG_RUNTIME; fi
set_env INTROSPECTION_SERVICE_ACCOUNT_CLIENT_ID "$SA_CLIENT_ID"
set_env INTROSPECTION_SERVICE_ACCOUNT_CLIENT_SECRET "$SA_SECRET"
set_env WAG_AS_ISSUER "$AS_ISSUER"
set_env WAG_TRUSTED_ISSUERS "$CP_URL/v1/applications/$WAG_CLIENT_ID"
set_env WAG_PLATFORM_ISSUER "$PLATFORM_ISSUER"
set_env WAG_CLIENT_ID "$WAG_CLIENT_ID"
set_env WAG_PLATFORM_PRIVATE_JWK "'$WAG_JWK'"
set_env ENTERPRISE_IDP_ISSUER "$ENTERPRISE_ISSUER"
set_env IDJAG_CLIENT_ID "$IDJAG_CLIENT_ID"
set_env IDJAG_CLIENT_SECRET "$IDJAG_SECRET"
set_env NEXT_PUBLIC_INTROSPECTION_SPA_CLIENT_ID "$SPA_CLIENT_ID"
if [ -n "${FEDERATED_CLIENT_ID:-}" ]; then
  set_env NEXT_PUBLIC_APPLICATION_TYPE jwks
  set_env FEDERATED_CLIENT_ID "$FEDERATED_CLIENT_ID"
  set_env NEXT_PUBLIC_IDP_PROVIDER supabase
  set_env NEXT_PUBLIC_IDP_ISSUER "$SUPABASE_ISSUER"
  set_env NEXT_PUBLIC_SUPABASE_URL "$SUPABASE_URL"
  set_env NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY "$SUPABASE_KEY"
fi
unset_env IDJAG_RESOURCE
set_env ENTERPRISE_IDP_PRIVATE_JWK "'$IDJAG_JWK'"
mv "$ENV_FILE.tmp" "$ENV_FILE"

say "wrote $(pwd)/$ENV_FILE (the client secrets are in it, not printed here)"

if [ -z "$WAG_REGISTERED" ]; then
  cat >&2 <<EOF

This CLI cannot register a workload platform yet (no \`idps create --grant-profile\`).
Signed in to the Introspection web app, run this in its browser devtools console:

  await fetch("$CP_URL/v1/applications/$WAG_ID/idps", {method:"POST", credentials:"include", headers:{"content-type":"application/json"}, body: JSON.stringify({issuer:"$PLATFORM_ISSUER", grant_profile:"wag"})}).then(r=>r.json())
EOF
fi

if [ -n "${FEDERATED_CLIENT_ID:-}" ]; then
  JWKS_NEXT="/jwks signs in with your Supabase project, $SUPABASE_URL."
else
  JWKS_NEXT="/jwks signs in with your own Supabase project: pnpm run setup:supabase sets it up."
fi
cat >&2 <<EOF

Next: pnpm dev (restart it if it is running), then open http://localhost:3200.
$JWKS_NEXT
EOF
