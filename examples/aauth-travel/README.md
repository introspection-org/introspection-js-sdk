# Flight Sector: an AAuth travel demo

Flight Sector books work travel for other companies' employees. An employee messages Flight Sector's travel agent, and the agent proposes the trip to **that employee's company**. The traveller's manager approves the trip once, with its budget; bookings within it then need no one, and one over what is left goes back to the manager. Once they decide, the conversation picks up by itself.

The agent holds no credential and the model decides nothing: every booking runs on [AAuth](https://github.com/dickhardt/AAuth) (-11, three-party, with a mission), checked first by Flight Sector's Cedar rails in the platform's egress. [HOW-IT-WORKS.md](./HOW-IT-WORKS.md) covers the parties and the flow; [WALKTHROUGH.md](./WALKTHROUGH.md) steps through the code.

## Run it

You need Node 24, pnpm, [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) (`brew install cloudflared`) and an Introspection account. No domain and no Cloudflare account.

```bash
pnpm add -g @introspection-ai/cli   # after `pnpm setup` once, if pnpm has no global directory yet
introspection login          # your organization and project
pnpm install
pnpm dev
```

Then open `http://localhost:3400` and send a sample prompt as Sam. Without `RESEND_API_KEY`, Dana's emails, with their codes, appear on the page and in the console.

`pnpm dev` serves the app on `:3400`, gives the booking provider and the Browserbase mock public https URLs through free Cloudflare tunnels (the platform's egress and Person Server call them), and sets up your project on whichever Introspection `introspection login` chose. The first time on a stack it creates:

1. **The agent:** a repository Introspection hosts, seeded from the public [travel-agent recipe](https://github.com/introspection-recipes/recipe-travel-agent), and its runtime.
2. **Flight search:** Browserbase's hosted MCP with `BROWSERBASE_API_KEY` set, otherwise this app's mock.
3. **The booking provider** as an AAuth connector, from [`introspection/booking.json`](./introspection/booking.json), acting as a new `Flight Sector agent` application. The connector allows the provider's public host, and the runtime's `BOOKING_API_URL` variable tells the recipe where to call it.
4. **Sam** as a customer member with the seniority the recipe's rules read, from [`introspection/sam.json`](./introspection/sam.json).
5. **Client secrets** for two applications, in `.env.local` with the rest of the settings: the agent's, which the demo page signs in with, and, with the hosted Person Server, **Acme approvals**, which may only read and answer approvals.

### Public URLs

The platform's egress and Person Server call the booking provider and the Browserbase mock, so `pnpm dev` gives each a public https URL through Cloudflare:

- **By default, a quick tunnel:** free, with no domain and no Cloudflare account, at a new `https://<words>.trycloudflare.com` each run. `pnpm dev` points your project's connector, `BOOKING_API_URL` and flight-search binding at the new URLs as it starts, so a restart needs nothing from you. What it does break is anything in flight: a trip waiting on Dana, or an approval link from the last run. Cloudflare treats quick tunnels as for testing, with no uptime guarantee.
- **For stable URLs, a named tunnel on your own domain:** the same every run, which is what to use when presenting. The domain must be on Cloudflare (the free plan is enough). Once:

  ```bash
  cloudflared tunnel login               # pick your domain's zone
  ```

  then run `FLIGHTSECTOR_DOMAIN=example.dev pnpm dev`. It creates a tunnel named `flightsector` and routes `flightsector-booking.example.dev` and `flightsector-browserbase.example.dev` (and `flightsector-ps.example.dev` with `PERSON_SERVER=acme`) to it. The names are one level under the domain because Cloudflare's included certificate covers `*.example.dev` but not deeper names.

### Options

- `PERSON_SERVER=acme pnpm dev` has Acme run its own Person Server here, built on [`@introspection-sdk/aauth-person-server`](../../packages/introspection-aauth-person-server), instead of Introspection's hosted one.
- `AAUTH_SIGNING_ALG=ML-DSA-65 pnpm dev` signs the booking provider's and Acme's tokens with post-quantum ML-DSA-65 keys (Node.js 24.7 or later), each publishing its Ed25519 key beside it.
- `BROWSERBASE_API_KEY=… pnpm dev` searches real flights through Browserbase's hosted MCP instead of the mock.
- `FLIGHT_SEARCH=browser pnpm dev` searches flights through our own browser-use client, [`@introspection-sdk/browser-agent`](../../packages/introspection-browser-agent), instead of Browserbase. The flight search binding points at this app's `/browser/mcp`, which speaks Browserbase's MCP tools so the recipe is unchanged, and drives a real Chrome over CDP:

  ```bash
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --remote-debugging-port=9222 --user-data-dir="$HOME/.introspection/browser/flightsector"
  FLIGHT_SEARCH=browser pnpm dev
  ```

  The browser loads this app's own search page (`/flights`), types into it and reads the results from the page, so a search needs no live airline site; `FLIGHT_SEARCH_SITE=live` sends it to Google Flights instead. `act` needs `TYPESAFE_API_KEY`, for Jev to choose each step. `BROWSER_CDP_URL` names another browser, such as a hosted provider's CDP endpoint. The binding's bearer, `BROWSER_SEARCH_KEY` in `.env.local`, is the only caller this endpoint answers, since it drives a browser.

[HOW-IT-WORKS.md](./HOW-IT-WORKS.md) covers the parties and the flow; [WALKTHROUGH.md](./WALKTHROUGH.md) steps through the code.

## Without Introspection

`pnpm e2e` checks the AAuth protocol between the booking provider and Acme's Person Server with no backend: a script plays the agent, signing its requests the way the platform's egress would, from a test Agent Provider of its own. No model, recipe or rules run; it is a protocol test, not the demo. It names each party at `https://<name>.localhost` through a [portless](https://www.npmjs.com/package/portless) proxy on :443, started once with `sudo npx -y portless@0.15.11 proxy start`; `E2E_TUNNEL=cloudflare pnpm e2e` uses Cloudflare quick tunnels instead. `E2E_SIGNING_ALG=ML-DSA-65 pnpm e2e` runs it with ML-DSA-65 keys, the agent's session key included, which needs an `@hellocoop/httpsig` that implements ML-DSA; `E2E_SESSION_ALG` sets the session key alone.

## When it doesn't work

- **`pnpm dev` says AAuth is not enabled:** the stack you are logged in to serves no Agent Provider or hosted Person Server yet; try `PERSON_SERVER=acme`, or another stack.
- **An agent token is refused:** its Agent Provider must be in `TRUSTED_AGENT_PROVIDERS`; `pnpm dev` sets it from your stack.
- **No email:** without `RESEND_API_KEY` it is in the console, not your inbox.
