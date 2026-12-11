# Setting up the auth example

The [README](../README.md#quickstart) covers the scripted setup. This page says what it does, and how to set up the modes it leaves out.

## What setup does

It reads the Control Plane URL and project from `introspection whoami`, then:

- creates a `service_account` application, "Auth example service account", and
  a client secret for it (`INTROSPECTION_SERVICE_ACCOUNT_CLIENT_ID` / `_SECRET`);
- creates a `jwks` application, "Auth example workload platform"
  (`WAG_CLIENT_ID`, and `WAG_TRUSTED_ISSUERS` as
  `{CP}/v1/applications/{client_id}`), and registers this app as its workload
  platform with `introspection applications idps create --grant-profile wag`
  (see [Workload Authorization Grant](wag.md); the flag
  ships in the CLI release that follows introspection-sdk 0.61.0). A CLI
  without `--grant-profile` gets a `fetch` to paste into the browser console
  of the Introspection web app instead;
- generates `WAG_PLATFORM_PRIVATE_JWK`, so restarts keep the key the Control
  Plane has cached;
- sets `NEXT_PUBLIC_INTROSPECTION_PROJECT`, `NEXT_PUBLIC_INTROSPECTION_CP_URL`
  and, for a local Control Plane on `:8000`, `INTROSPECTION_DP_URL` (`:8002`);
- picks two runtimes: `WAG_RUNTIME`, the one `/wag` runs, whose `partner`
  MCP binding uses the `workload_grant` connector (`wag-partner-agent` if the
  project has it), and `INTROSPECTION_RUNTIME` for every other mode
  (`partner-agent` if the project has it). It is never the WAG runtime, nor a
  managed runtime such as the Operator, which runs only in development
  sessions. `--runtime` and `--wag-runtime` choose them instead.

The secret goes into `.env.local` (mode `600`) and is never printed. A rerun
reuses the applications by name; it leaves an existing `.env.local` alone
unless you pass `--force`, which updates it in place and keeps its secret and
signing key. `--project` and `--url` override what the login chose; `--help`
lists the options.

The Control Plane fetches this app's signing keys from its issuers
(`/api/workload`, `/api/enterprise`) and calls its WAG token endpoint
(`/api/wag`), and a sandbox calls its MCP server (`/api/mcp`), so the app must be
on public HTTPS: `pnpm tunnel`, as above, or a deployment.
`--platform-issuer` names that host, and `MCP_SERVER_URL` becomes its `/api/mcp`
(`--mcp-url` overrides it). A quick tunnel's host changes on every start, so
rerun setup with `--force` after a restart, since the issuers are registered by
URL; a `TUNNEL_DOMAIN` host, on a domain in your own Cloudflare account, does not.

`/jwks` signs in with your own Supabase project, with asymmetric JWT signing keys: `pnpm run setup:supabase` asks for its URL and publishable key, creates the "Auth example Supabase" `jwks` application with `{url}/auth/v1` as its issuer and writes `.env.local`. Without it, setup skips `/jwks`. The MCP/RLS demos still need the manual steps below.

## The runtime every mode but /wag runs

A project needs a runtime for the other modes that is neither the WAG runtime
nor the Operator: `partner-agent` is the [WAG runtime](wag.md#the-wag-runtime)'s
recipe without its `auth-example-wag` connector, so its `partner` MCP server is
whatever endpoint the project binds to `partner`, not the workload grant. In a
copy of that recipe, set `name: partner-agent` in its `.introspection/` manifest
and remove the `connectors` list, then:

```bash
introspection repositories add partner-agent --provider introspection
introspection runtimes create --yes
pnpm setup:apps --force          # picks partner-agent
```

## Application types

Application types are mutually exclusive: each offers one way in, and an app
that needs two registers two applications. That is why this sample asks for a
separate `service_account` application even in the `/jwks` and `/spa` modes —
its broker resolves runtimes on the Control Plane with it.

| Type              | Sign-in it offers                                        | Grants                                       | Secret |
| ----------------- | -------------------------------------------------------- | -------------------------------------------- | ------ |
| `service_account` | Server credentials                                       | `client_credentials`                         | Yes    |
| `jwks`            | Your own IdP's JWT, exchanged by RFC 8693 token exchange | none (gated on its attached issuers)         | No     |
| `spa`             | Introspection-hosted login, optionally brokered          | `authorization_code` + PKCE, `refresh_token` | No     |
| `native`          | Email codes on Introspection accounts (mobile, desktop)  | `email_code`, `device_code`, `refresh_token` | No     |

The grants are derived from the type; you never send them. The `device_code`
grant is in the `native` list but is not yet reachable with an application's
`client_id`. Types other than `service_account` need a Max or Enterprise plan.
A `native` app has
no route here, because its sign-in runs in the app rather than in a browser
broker: see [`examples/api/native-email-code.ts`](../api/native-email-code.ts)
and `AuthClient` in `@introspection-sdk/introspection-node`. Its token is a
Data Plane credential for a `customer` member, so it runs tasks by
`runtime_id` and does not call Control Plane routes.

The headline for partners: in `/jwks` mode the same app **also plays the
partner MCP server** (`app/api/mcp`). Every MCP request carries a
platform-minted **identity assertion** (a short-lived ES256 JWT signed with the
application's own key) which the server verifies against the application's
published JWKS — so the partner authenticates the end user without ever holding
an Introspection credential. See
https://docs.introspection.dev/platform/applications.

## Manual setup

Install the CLI, authenticate once as an org owner, then create one application
per mode. Note each printed `client_id` for the env vars below. `/jwks` needs a
Supabase project with asymmetric JWT signing keys (ES256/RS256), so its JWKS is
published at `{issuer}/.well-known/jwks.json`; legacy HS256 shared-secret tokens
are rejected.

```bash
npm install -g @introspection-ai/cli   # or run any command via `npx @introspection-ai/cli …`

introspection login   # signs in as your member; selects your project
```

**SPA** (hosted login):

```bash
introspection applications create --type spa --name "Hosted SPA" \
  --redirect-uri http://localhost:3200/callback \
  --allowed-origin http://localhost:3200
# → client_id → NEXT_PUBLIC_INTROSPECTION_SPA_CLIENT_ID
```

**Service account** (machine token):

```bash
introspection applications create --type service-account --name "CI runner"
# → client_id → INTROSPECTION_SERVICE_ACCOUNT_CLIENT_ID (note the printed `id`)
introspection applications secrets create --app <service_account_app_id>
# → secret, shown once → INTROSPECTION_SERVICE_ACCOUNT_CLIENT_SECRET
```

Applications carry no secret themselves; a `service_account` holds one or more
client secrets, minted separately so they can be rotated.

**JWKS** (bring-your-own-IdP) **+ partner MCP endpoint**. A `jwks` app
verifies the IdP's own JWT against `{issuer}/.well-known/jwks.json` and has no
redirect URIs. Its token exchange requires the IdP's expected audience: a
Supabase session token carries `aud: authenticated`, and an application created
today refuses an IdP registered without one:

```bash
introspection applications create --type jwks --name "Partner JWKS" \
  --allowed-origin http://localhost:3200
# → client_id → FEDERATED_CLIENT_ID  (note the printed `id` for --app below)
introspection applications idps create --app <application id> \
  --provider supabase --issuer https://<ref>.supabase.co/auth/v1 \
  --audience-client-id authenticated

# Register this app's /api/mcp endpoint and link it
# (the link installs the application's ES256 assertion signing keys):
introspection endpoints create --name "sample-auth partner mcp" \
  --base-url https://host.docker.internal:3443/api/mcp \
  --assertion-claim role=authenticated \
  --app <jwks_app_id>
```

The app's assertion JWKS — which the sample MCP verifies against — is published
at `{CP}/v1/applications/<jwks_client_id>/.well-known/jwks.json` →
`MCP_ASSERTION_JWKS_URL`. See the
[Applications & Auth guide](https://docs.introspection.dev/platform/applications)
for details.

## Configure & run

```bash
cp .env.example .env.local
# fill in the client ids / secret / issuer for the modes you created above
# (NEXT_PUBLIC_INTROSPECTION_PROJECT and *_CP_URL are required)

pnpm install                                   # from the repo root
pnpm --filter introspection-example-auth dev   # → http://localhost:3200
# or: cd examples/auth && pnpm dev
```

`/jwks` signs in at Supabase headlessly (session reuse or `signInWithPassword`),
exchanges the Supabase access token via RFC 8693 token-exchange, opens the DP
session, then creates a task whose events stream into the page. Its default
prompt ("remember my favorite color…") exercises the MCP round-trip:
`mcp_get_value` / `mcp_set_value` are auto-discovered as agent tools and the
assertion is injected at the egress boundary — the agent never sees it.

## Database-enforced isolation (RLS) — optional

By default the MCP stores values in an in-process Map (`MCP_VALUES_BACKEND=memory`).
Point it at **Supabase** or **Neon** (`MCP_VALUES_BACKEND=supabase|neon`) to demo
database-enforced isolation: values live in an RLS-protected `mcp_values` table,
and the MCP forwards the identity assertion **verbatim** to PostgREST — so the
database (not app code) scopes every read/write by the assertion's `sub`. The
MCP route is deliberately plain `fetch` against the PostgREST surface, so the
pattern ports unchanged to `supabase-js` or the JS SDK. Requires the app's
issuer registered as a third-party auth integration and the table provisioned;
see https://docs.introspection.dev/platform/applications.
