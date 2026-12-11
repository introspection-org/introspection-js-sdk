# auth — B2B2C auth modes & per-application signing keys

A minimal Next.js app that shows how a partner application signs its end users
into Introspection — and how **per-application signing keys** let a partner MCP
server authenticate the platform's calls as the end user. One route per mode;
the landing page (`/`) is the decision table.

Every mode obtains an Introspection token → exchanges it at the Data Plane for
an `intro_dp_session` cookie → then creates and streams a task against a
runtime, **with no API key in the browser**.

> Uses the SDK workspace packages for every Introspection call. The confidential
> broker resolves the Data Plane URL and runtime server-side; local Data Plane
> traffic goes through a same-origin proxy so the session cookie behaves like it
> does in deployment. Works against the hosted platform
> (`https://api.introspection.dev`) or a self-hosted stack.

## What it demonstrates

| Route              | Application type    | Who it's for                                           | End-user identity                                  |
| ------------------ | ------------------- | ------------------------------------------------------ | -------------------------------------------------- |
| `/jwks`            | `jwks`              | You have your own IdP (Supabase, Auth0, any JWKS)      | `customer` member, proven by the partner IdP       |
| `/spa`             | `spa`               | Introspection-hosted login (PKCE), optionally brokered | Introspection member (or `customer` if brokered)   |
| `/service-account` | `service_account`   | No end users (server / CI)                             | caller-asserted via `metadata.identity`            |
| `/workload`        | typed (+ WAG IdP)   | You run agents and vouch for them (workload platform)  | the application's agent member; WAG `sub` audited  |
| `/idjag`           | `jwks` (+ your IdP) | Your IdP grants an agent access for a person           | `customer` member for the ID-JAG `sub`             |
| `/api/mcp`         | partner MCP server  | the integration partner's MCP                          | the verified assertion `sub` (per-user scratchpad) |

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

## Quickstart

You need Node ≥ 22, `pnpm`, `jq`, [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
and the [`introspection` CLI](https://docs.introspection.dev/cli), signed in as an
**organization owner** (creating applications is an owner operation; an API key
can't do it). `introspection login` chooses the Control Plane: production unless
you pass `--url`.

```bash
npm install -g @introspection-ai/cli
introspection login                          # selects your project

cd examples/auth
pnpm dev                                     # terminal 1 → http://localhost:3200
TUNNEL_DOMAIN=intro.dev pnpm tunnel          # terminal 2 → https://dev-<you>-auth.intro.dev
TUNNEL_DOMAIN=intro.dev scripts/setup.sh     # terminal 3, then restart pnpm dev
```

The platform reaches this app, not just your browser: the Control Plane fetches
its signing keys and a sandbox calls its MCP server, so `pnpm tunnel` puts it on
public HTTPS. With `TUNNEL_DOMAIN`, a domain in your Cloudflare account
(`cloudflared tunnel login` once), the host is `dev-<you>-auth.<domain>` on every
run; without it, a quick tunnel's `*.trycloudflare.com` host, new each run, which
setup then takes as `--platform-issuer https://<host>/api/workload`. While the
tunnel runs, anyone with the host can call this app's token routes: stop it when
you finish. Open the pages on `http://localhost:3200`; the tunnel host works in a
browser too once `pnpm dev` has restarted with `TUNNEL_DOMAIN` set.

Setup creates the applications, registers this app's issuers and writes
`.env.local`; a rerun reuses them by name (`--force` updates `.env.local` in
place). Against a local introspection-cloud stack, see
[Against a local stack](#against-a-local-stack).

## Try each mode

Each page signs in its way, runs a task on a runtime and streams it, ending with
`✓ conversation logged`. The default prompt on each page is the one to use.

| Page               | Needs, beyond setup                         | You should see                                                                    |
| ------------------ | ------------------------------------------- | --------------------------------------------------------------------------------- |
| `/service-account` | nothing                                     | the agent's answer; the task runs as the service account's agent                  |
| `/idjag`           | nothing                                     | the agent names a `customer` member for `alice`, the person in the ID-JAG         |
| `/workload`        | the WAG runtime, [below](#the-wag-runtime)  | `set_value` / `get_value` results saying `sub_type=workload, type=workload_grant` |
| `/jwks`, `/spa`    | your own IdP: [Manual setup](#manual-setup) | the agent's answer as the signed-in person                                        |

- **`/service-account`**: server credentials, no end user.
- **`/idjag`**: this app is an enterprise IdP. It signs an
  [ID-JAG](#identity-assertion-jwt-authorization-grant-id-jag) for a person,
  and the Control Plane mints a token for them as a `customer` member, with the
  application's agent as the actor.
- **`/workload`**: this app is a workload platform and the partner at once. It
  signs a [WAG](#workload-authorization-grant) for its agent and gets a token
  for the application's agent member ([B](#b-the-partners-agent-calls-the-platform-workload)),
  and the task's runtime calls this app's MCP server with a WAG of its own
  ([A](#a-the-platforms-runtime-calls-the-partner-apiwag-apimcp)).

### The WAG runtime

`/workload` runs `WAG_RUNTIME` (default `wag-partner-agent`): a runtime whose
`partner` MCP server is this app's `/api/mcp`, reached through a
`workload_grant` connector signed by "Auth example workload platform". Create it
once per project, with `HOST` your tunnel host:

```bash
HOST=dev-<you>-auth.intro.dev
APP=$(introspection applications list -o json \
  | jq -r '.[] | select(.name=="Auth example workload platform") | .id')
introspection connectors create --name "Auth example WAG" --slug auth-example-wag \
  --provider custom --auth-mode workload-grant --application-id "$APP" \
  --assertion-audience "https://$HOST/api/wag" --api-host "$HOST" \
  --scope get_value --scope set_value
introspection bindings endpoints create --name "Auth example partner MCP (WAG)" \
  --kind mcp --mcp-server-id partner --connector auth-example-wag \
  --endpoint-url "https://$HOST/api/mcp"
```

Then publish a Recipe named `wag-partner-agent` whose manifest lists
`connectors: [auth-example-wag]` and whose agent uses the `partner` server's
`get_value` and `set_value` tools: in its repository,
`introspection repositories add wag-partner-agent --provider introspection`
(it pushes the repository when it has no `origin`), then
`introspection runtimes create`. Rerun setup with `--force` so it picks the
runtime.

### What setup does

It reads the Control Plane URL and project from `introspection whoami`, then:

- creates a `service_account` application, "Auth example service account", and
  a client secret for it (`INTROSPECTION_SERVICE_ACCOUNT_CLIENT_ID` / `_SECRET`);
- creates a `jwks` application, "Auth example workload platform"
  (`WAG_CLIENT_ID`, and `WAG_TRUSTED_ISSUERS` as
  `{CP}/v1/applications/{client_id}`), and registers this app as its workload
  platform with `introspection applications idps create --grant-profile wag`
  (see [Workload Authorization Grant](#workload-authorization-grant); the flag
  ships in the CLI release that follows introspection-sdk 0.61.0). A CLI
  without `--grant-profile` gets a `fetch` to paste into the browser console
  of the Introspection web app instead;
- generates `WAG_PLATFORM_PRIVATE_JWK`, so restarts keep the key the Control
  Plane has cached;
- sets `NEXT_PUBLIC_INTROSPECTION_PROJECT`, `NEXT_PUBLIC_INTROSPECTION_CP_URL`
  and, for a local Control Plane on `:8000`, `INTROSPECTION_DP_URL` (`:8002`);
- picks two runtimes: `WAG_RUNTIME`, the one `/workload` runs, whose `partner`
  MCP binding uses the `workload_grant` connector (`wag-partner-agent` if the
  project has it), and `INTROSPECTION_RUNTIME` for every other mode, never the
  WAG runtime. `--runtime` and `--wag-runtime` choose them instead.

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
URL; a `TUNNEL_DOMAIN` host does not change.

### Against a local stack

Log the CLI in to introspection-cloud's `make dev` stack with
`introspection login --url http://localhost:8000` and setup needs no
`--platform-issuer`: the issuers stay on `http://localhost:3200`, the Data Plane
is `:8002`, and `pnpm dev` serves `/api/mcp` over TLS on
`https://host.docker.internal:3443` with the stack's certificate, which
`make dev-local-mcp` has the egress trust. No tunnel is needed.

The `/spa`, `/jwks` (federated Supabase sign-in) and MCP/RLS modes need your
own IdP, so the script leaves their variables as `.env.example` has them: set
them up with the manual steps below.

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

## Workload Authorization Grant

A Workload Authorization Grant (WAG,
[draft-carleton-workload-authz-grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/))
is a short-lived JWT (`typ: oauth-wag+jwt`) in which a workload platform vouches
for one of its workloads, presented to an authorization server with the RFC 7523
`urn:ietf:params:oauth:grant-type:jwt-bearer` grant. Its `sub` is opaque and the
authorization server need not have seen it before: trust rests on the issuer.
No refresh token is issued in either direction; re-sign and re-exchange.

The sample plays both sides.

### A. The platform's runtime calls the partner (`/api/wag`, `/api/mcp`)

Introspection signs a WAG for a runtime and exchanges it at the partner's token
endpoint, then calls the partner MCP server with the access token it gets back.

| Route                                                 | Role                                                                   |
| ----------------------------------------------------- | ---------------------------------------------------------------------- |
| `GET /api/wag/.well-known/oauth-authorization-server` | RFC 8414 metadata: `issuer`, `token_endpoint`, WAG profile             |
| `POST /api/wag/token`                                 | verifies the WAG, issues an access token for `/api/mcp`                |
| `POST /api/mcp`                                       | also accepts that token (`sub_type: workload`, `type: workload_grant`) |

The token endpoint (`lib/wag.ts`) requires `typ: oauth-wag+jwt`, an `iss` listed
in `WAG_TRUSTED_ISSUERS` (each `{CP}/v1/applications/{client_id}`, verified
against `{iss}/.well-known/jwks.json`), `aud` equal to `WAG_AS_ISSUER`, and
`sub`, `exp`, `iat` and a not-yet-used `jti`. It accepts ES256, ES384, ES512 and
ML-DSA-65 (the last where the Node runtime's WebCrypto implements it, Node
24.7+). The platform's WAG carries `sub: runtime/<id>` and may carry `nickname`
(display only), `project` and `runtime_group`, which a partner can use for its
own policy. The issued token is ES256, signed by a key generated at startup,
bound to `MCP_SERVER_URL`, scoped to the WAG's `scope` within
`WAG_ALLOWED_SCOPES`, and expires after 15 minutes or a minute after the WAG,
whichever is sooner; `/api/mcp` refuses a tool the scope does not name. Errors
are `400 {error, error_description}`, the description naming who must act.

The `issuer` in the metadata must equal, exactly, the URL the platform's
connector is configured with. Point the platform at it with a `workload_grant`
connector on a typed application, such as the `jwks` application
`scripts/setup.sh` creates (this needs the CLI release that follows
introspection-sdk 0.61.0):

```bash
introspection connectors create --name "Auth example WAG" --slug auth-example-wag \
  --provider custom --auth-mode workload-grant \
  --application-id <typed application id> \
  --assertion-audience https://<host>/api/wag \
  --api-host <host> --scope get_value --scope set_value
introspection bindings endpoints create --name "Auth example partner MCP (WAG)" \
  --kind mcp --mcp-server-id partner --connector auth-example-wag \
  --endpoint-url https://<host>/api/mcp
```

[The WAG runtime](#the-wag-runtime) runs these against the tunnel host.
`--application-id` takes the application's `id`, not its `client_id`;
`--assertion-algorithm ES256|ES384|ES512|ML-DSA-65` pins the signing algorithm.
`--api-host` is a bare host, without a port: the endpoint's host must match it.

Then add `{CP}/v1/applications/<that application's client_id>` to
`WAG_TRUSTED_ISSUERS`. Two parties reach this app, from different places. The
Control Plane fetches the metadata and exchanges the WAG, so `WAG_AS_ISSUER` and
the connector's audience must be a URL it reaches (`localhost` for a Control
Plane run with `make dev`). The sandbox calls the MCP server, so the endpoint
URL and `MCP_SERVER_URL` must be one it reaches over TLS, since the egress
reaches every MCP server that way. Against a local stack, `pnpm dev` serves
`/api/mcp` on `https://host.docker.internal:3443` with introspection-cloud's
`generated/emulate/mcp-tls.*` (setup.sh sets `MCP_TLS_CERT` / `MCP_TLS_KEY`), and
`make dev-local-mcp` in introspection-cloud has the egress trust it. The key and the replay set live in memory, so a
multi-instance deployment needs a persistent key and a shared replay store.

### B. The partner's agent calls the platform (`/workload`)

Here the sample is the workload platform: `POST /api/workload/token` signs a WAG
(`iss: WAG_PLATFORM_ISSUER`, `sub` from the request's `agent`, default
`agent/demo`, `aud: {CP}/v1/applications/{WAG_CLIENT_ID}`, 5-minute `exp`,
random `jti`, optional `scope` and `nickname`) and posts it to
`{CP}/v1/oauth/token` as `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`
with only the `assertion`: the CP resolves the application from `aud` and the
project from the application. The CP verifies the WAG against
`{WAG_PLATFORM_ISSUER}/.well-known/jwks.json`, served by
`/api/workload/.well-known/jwks.json`, and returns
`{access_token, token_type, expires_in, scope, dp_url}`: a project-scoped Data
Plane token whose member is the application's agent member. The agent's WAG
`sub` is recorded in the CP audit trail. The `/workload` page runs a task with
it like the other modes.

The signing key is generated at startup unless `WAG_PLATFORM_PRIVATE_JWK` holds
a private EC P-256 JWK; set it for anything that restarts, since a new key
invalidates what the CP has cached.

Register the issuer on the CP (`scripts/setup.sh` does this). A `jwks`
application created after the WAG release is `typed`; add a WAG registration to
it:

```bash
introspection applications idps create --app <application id> \
  --issuer http://localhost:3200/api/workload --grant-profile wag
# optional: --tenant-claim C --tenant-value V, --required-claim CLAIM=VALUE (repeatable)
```

On a CLI without `--grant-profile`, post the same body to the Control Plane:

```bash
curl -X POST "$CP/v1/applications/<application id>/idps" \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"issuer": "http://localhost:3200/api/workload", "grant_profile": "wag"}'
```

Optional fields: `tenant_claim` / `tenant_value` (a claim the WAG must carry
with that value) and `required_claims`. Set `WAG_CLIENT_ID` to the application's
`client_id`. The issuer must be reachable from the CP; for a CP in Docker, set
`WAG_PLATFORM_ISSUER` (and register) `http://host.docker.internal:3200/api/workload`.

## Identity Assertion JWT Authorization Grant (ID-JAG)

An ID-JAG
([draft-ietf-oauth-identity-assertion-authz-grant](https://datatracker.ietf.org/doc/draft-ietf-oauth-identity-assertion-authz-grant/))
is a short-lived JWT (`typ: oauth-id-jag+jwt`) in which an enterprise identity
provider grants an agent access to another application on behalf of a person
it has signed in, presented with the RFC 7523 `jwt-bearer` grant. Where a WAG's
`sub` is the agent, an ID-JAG's `sub` is the person: the token the Control
Plane mints acts for that person, as a `customer` member, with the
application's agent as the actor.

Here the sample is the enterprise IdP (`/idjag`). `POST /api/idjag/token`:

1. reads the Control Plane's issuer from
   `{CP}/.well-known/oauth-authorization-server`;
2. signs an ID-JAG: `iss: ENTERPRISE_IDP_ISSUER`, `sub` from the request's
   `user` (default `alice`), `aud` the Control Plane's issuer,
   `client_id: IDJAG_CLIENT_ID`, 5-minute `exp`, random `jti`, optional `scope`
   and `email`;
3. posts it to `{CP}/v1/oauth/token` as
   `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` with `client_id`,
   `client_secret` (`IDJAG_CLIENT_SECRET`) and `project`.

The CP authenticates the application, checks that the ID-JAG names it in
`client_id` and the CP in `aud`, verifies it against
`{ENTERPRISE_IDP_ISSUER}/.well-known/jwks.json`, served by
`/api/enterprise/.well-known/jwks.json`, refuses a reused `jti`, caps the
`scope` claim to the application's ceiling, and returns
`{access_token, token_type, expires_in, scope, dp_url}`. An ID-JAG may also name
`resource`, which must then be the project's Data Plane `/v1/mcp`. The same
person resolves to the same member every time (`{application_idp_id}:{sub}`).
The page runs a task with the token like the other modes; its prompt asks the
agent which member it acts as.

Register the IdP on a `jwks` application (`scripts/setup.sh` creates "Auth
example enterprise IdP" and does this):

```bash
introspection applications create --type jwks --name "Auth example enterprise IdP"
# → client_id → IDJAG_CLIENT_ID (note the printed `id` for --app below)
introspection applications secrets create --app <application id> --name auth-example
# → secret → IDJAG_CLIENT_SECRET
introspection applications idps create --app <application id> \
  --issuer http://localhost:3200/api/enterprise
```

A registration with no `--grant-profile` is an end-user federation, which is
what an ID-JAG needs; a `wag` registration is never read for one. The signing
key is generated at startup unless `ENTERPRISE_IDP_PRIVATE_JWK` holds a private
EC P-256 JWK. The issuer must be reachable from the CP; for a CP in Docker, run
`scripts/setup.sh --platform-issuer http://host.docker.internal:3200/api/workload`,
which moves this issuer to the same host.

The platform verifies ID-JAGs; it does not yet issue them to partners. To call
a partner as a person, use the identity assertion (`/jwks` and `/api/mcp`); to
call one as the runtime, use a WAG (above).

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
