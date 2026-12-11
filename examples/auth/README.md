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

| Page               | Needs, beyond setup                                                     | You should see                                                                    |
| ------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `/service-account` | nothing                                                                 | the agent's answer; the task runs as the service account's agent                  |
| `/idjag`           | nothing                                                                 | the agent names a `customer` member for `alice`, the person in the ID-JAG         |
| `/workload`        | [the WAG runtime](docs/workload-authorization-grant.md#the-wag-runtime) | `set_value` / `get_value` results saying `sub_type=workload, type=workload_grant` |
| `/jwks`, `/spa`    | your own IdP: [manual setup](docs/setup.md#manual-setup)                | the agent's answer as the signed-in person                                        |

- **`/service-account`**: server credentials, no end user.
- **`/idjag`**: this app is an enterprise IdP. It signs an
  [ID-JAG](docs/id-jag.md) for a person,
  and the Control Plane mints a token for them as a `customer` member, with the
  application's agent as the actor.
- **`/workload`**: this app is a workload platform and the partner at once. It
  signs a [WAG](docs/workload-authorization-grant.md) for its agent and gets a token
  for the application's agent member ([B](docs/workload-authorization-grant.md#b-the-partners-agent-calls-the-platform-workload)),
  and the task's runtime calls this app's MCP server with a WAG of its own
  ([A](docs/workload-authorization-grant.md#a-the-platforms-runtime-calls-the-partner-apiwag-apimcp)).

## Against a local stack

Log the CLI in to introspection-cloud's `make dev` stack with
`introspection login --url http://localhost:8000` and setup needs no
`--platform-issuer`: the issuers stay on `http://localhost:3200`, the Data Plane
is `:8002`, and `pnpm dev` serves `/api/mcp` over TLS on
`https://host.docker.internal:3443` with the stack's certificate, which
`make dev-local-mcp` has the egress trust. No tunnel is needed.

## More

- [Setting up](docs/setup.md): what `setup.sh` does, the application types, manual setup for `/jwks` and `/spa`, and database-enforced isolation (RLS).
- [Workload Authorization Grant](docs/workload-authorization-grant.md): both directions, and creating the WAG runtime.
- [ID-JAG](docs/id-jag.md): the enterprise-IdP grant.
- Applications: https://docs.introspection.dev/platform/applications
