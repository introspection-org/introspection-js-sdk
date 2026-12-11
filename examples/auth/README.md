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
pnpm tunnel         # terminal 1 → https://<name>.trycloudflare.com
pnpm dev            # terminal 2 → http://localhost:3200
```

The platform reaches this app, not just your browser: the Control Plane fetches
its signing keys and a sandbox calls its MCP server, so `pnpm tunnel` puts it on
public HTTPS through a Cloudflare quick tunnel, which needs no account. Setup
registers that host, which changes each time the tunnel starts: after a tunnel
restart, restart `pnpm dev` too. For a host that stays the same, set
`TUNNEL_DOMAIN` to a domain in your own Cloudflare account (`cloudflared tunnel
login` once) for both commands; the host is then `dev-<you>-auth.<domain>`.

While the tunnel runs, anyone with its host can call this app's token routes:
stop it when you finish. Open the pages on `http://localhost:3200`.

`pnpm dev` runs `scripts/setup.sh` first whenever `.env.local` is missing or
registers another host than the running tunnel. Setup creates the applications,
registers this app's issuers and writes `.env.local`; a rerun reuses them by
name. Run it yourself for its options (`scripts/setup.sh --help`). Against a local introspection-cloud stack, see
[Against a local stack](#against-a-local-stack).

## Try each mode

Each page signs in its way, runs a task and streams it, ending with
`✓ conversation logged`; use the page's default prompt.

| Mode               | For                                            | Needs                                                            | You should see                                                         |
| ------------------ | ---------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `/service-account` | servers and CI, with no end users              | nothing                                                          | the agent's answer, as the application's agent                         |
| `/idjag`           | your IdP granting an agent access for a person | the tunnel                                                       | the agent names a `customer` member for `alice`                        |
| `/wag`             | agents your platform runs and vouches for      | the tunnel and [the WAG runtime](docs/wag.md#the-wag-runtime)    | `set_value` / `get_value` via `sub_type=workload, type=workload_grant` |
| `/jwks`            | your own IdP: Supabase, Auth0, any JWKS issuer | your IdP: [manual setup](docs/setup.md#manual-setup)             | the agent's answer, as a `customer` member                             |
| `/spa`             | sign-in on Introspection's hosted login        | an `spa` application: [manual setup](docs/setup.md#manual-setup) | the agent's answer, as the signed-in member                            |

How [ID-JAG](docs/id-jag.md) and [WAG](docs/wag.md) work, in both directions,
is in `docs/`. The app also serves a partner MCP server, `/api/mcp`, which the
agent calls and which authenticates each call by the identity the platform
asserts.

## Against a local stack

Log the CLI in to introspection-cloud's `make dev` stack with
`introspection login --url http://localhost:8000` and setup needs no
`--platform-issuer`: the issuers stay on `http://localhost:3200`, the Data Plane
is `:8002`, and `pnpm dev` serves `/api/mcp` over TLS on
`https://host.docker.internal:3443` with the stack's certificate, which
`make dev-local-mcp` has the egress trust. No tunnel is needed.

## More

- [Setting up](docs/setup.md): what `setup.sh` does, the application types, manual setup for `/jwks` and `/spa`, and database-enforced isolation (RLS).
- [Workload Authorization Grant](docs/wag.md): both directions, and creating the WAG runtime.
- [ID-JAG](docs/id-jag.md): the enterprise-IdP grant.
- Applications: https://docs.introspection.dev/platform/applications
