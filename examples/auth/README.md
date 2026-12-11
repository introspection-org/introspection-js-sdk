# auth — B2B2C auth modes & per-application signing keys

A minimal Next.js app that shows how a partner application signs its end users
into Introspection — and how **per-application signing keys** let a partner MCP
server authenticate the platform's calls as the end user. One route per mode;
the landing page (`/`) is the decision table.

Every mode obtains an Introspection token → exchanges it at the Data Plane for
an `intro_dp_session` cookie → then creates and streams a task against a
runtime, **with no API key in the browser**.

## Prerequisites

Once:

```bash
brew install cloudflared jq                 # or your platform's packages
npm install -g @introspection-ai/cli
pnpm install                                # from the repository root, Node ≥ 22
introspection login                         # an organization owner; selects your project
```

## Quickstart

```bash
cd examples/auth
pnpm tunnel         # terminal 1 → https://<name>.trycloudflare.com
pnpm dev            # terminal 2 → http://localhost:3200
```

- **`pnpm tunnel`** puts this app on public HTTPS through a Cloudflare quick
  tunnel, which needs no account: the Control Plane fetches its signing keys and
  a sandbox calls its MCP server. Anyone with the host can call its token routes
  while it runs, so stop it when you finish.
- **`pnpm dev`** runs `scripts/setup.sh` first whenever `.env.local` is missing
  or names another tunnel host: it creates the applications, registers this
  app's issuers on the tunnel host and writes `.env.local`. A rerun reuses the
  applications by name; `scripts/setup.sh --help` lists its options.
- **Open the pages on `http://localhost:3200`.**

A quick tunnel's host changes each time it starts, so after restarting it,
restart `pnpm dev` too. For a host that stays the same, set `TUNNEL_DOMAIN` to a
domain in your own Cloudflare account (`cloudflared tunnel login` once) for both
commands; the host is then `dev-<you>-auth.<domain>`.

## Try each mode

Each page signs in its way, runs a task and streams it, ending with
`✓ conversation logged`; use the page's default prompt.

| Mode               | For                                            | Needs                                                             | You should see                                                         |
| ------------------ | ---------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `/service-account` | servers and CI, with no end users              | nothing                                                           | the agent's answer, as the application's agent                         |
| `/spa`             | sign-in on Introspection's hosted login        | nothing                                                           | the agent's answer, as the signed-in member                            |
| `/idjag`           | your IdP granting an agent access for a person | the tunnel                                                        | the agent names a `customer` member for `alice`                        |
| `/wag`             | agents your platform runs and vouches for      | the tunnel and [the WAG runtime](docs/wag.md#the-wag-runtime)     | `set_value` / `get_value` via `sub_type=workload, type=workload_grant` |
| `/jwks`            | your own IdP: Supabase, Auth0, any JWKS issuer | your Supabase project: [manual setup](docs/setup.md#manual-setup) | the agent's answer, as a `customer` member                             |

The app also serves a partner MCP server, `/api/mcp`, which the agent calls and
which authenticates each call by the identity the platform asserts.

## Workload Authorization Grant

`/wag` plays both sides of a WAG: as a workload platform it vouches for its
agent and gets a token for it, and as the partner it accepts the platform
runtime's own WAG at `/api/wag` before serving `/api/mcp`. See
[docs/wag.md](docs/wag.md).

## Identity Assertion JWT Authorization Grant (ID-JAG)

`/idjag` plays an enterprise IdP: it signs an ID-JAG for a person, and the
Control Plane mints a token for them as a `customer` member, with the
application's agent as the actor. See [docs/id-jag.md](docs/id-jag.md).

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
