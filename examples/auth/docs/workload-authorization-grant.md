# Workload Authorization Grant in the auth example

A Workload Authorization Grant (WAG,
[draft-carleton-workload-authz-grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/))
is a short-lived JWT (`typ: oauth-wag+jwt`) in which a workload platform vouches
for one of its workloads, presented to an authorization server with the RFC 7523
`urn:ietf:params:oauth:grant-type:jwt-bearer` grant. Its `sub` is opaque and the
authorization server need not have seen it before: trust rests on the issuer.
No refresh token is issued in either direction; re-sign and re-exchange.

The sample plays both sides.

## A. The platform's runtime calls the partner (`/api/wag`, `/api/mcp`)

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

## B. The partner's agent calls the platform (`/workload`)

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

## The WAG runtime

`/workload` runs `WAG_RUNTIME` (default `wag-partner-agent`): a runtime whose
`partner` MCP server is this app's `/api/mcp`, reached through a
`workload_grant` connector signed by "Auth example workload platform". Create it
once per project, with `HOST` your tunnel host:

```bash
HOST=$(cat .tunnel-host)      # the host `pnpm tunnel` serves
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
