# @introspection-sdk/browser-agent

Drive any Chromium over raw CDP with text-first, guarded actions and pluggable
models. It works against the platform's browser sidecar, a local Chrome, or a
hosted provider's `cdp_ws_url` (Kernel, Browserbase). Its runtime
dependencies are `@opentelemetry/api`, `@introspection-sdk/types` and, for Jev,
TypeSafe's own `@typesafe-ai/sdk`.

- **`browser.v1` page script.** Injected into every tab, it turns the page into
  an element table with opaque `el_…` handles. Actions only land on an element
  a previous `observe` returned, after checking that it is still there,
  enabled, not covered, and still means what it did: an element whose row,
  form or state changed since it was observed is refused. A navigation
  invalidates every handle. After each input the page is given time to render
  it, and an autocomplete field until its suggestions stop changing.
  `observe({ scope: "viewport" })` returns only what is on screen, which is
  what a decision model should see.
- **Drivers.** `DecisionDriver` (a decision model such as TypeSafe's Jev:
  operation and target in one request, about 200 ms, on the
  viewport, with each answer validated before it acts), `ClaudeDriver`,
  `OpenAICompatibleDriver`, and
  `GatedDriver`, which re-decides only the steps the fast driver is unsure of.
  `DecisionDriver` follows the loop of
  [`browser-use/jev-ultrafast`](https://github.com/browser-use/jev-ultrafast),
  Browser Use and TypeSafe's Python reference agent. That repository is our
  behavioural reference, not a dependency.
- **`session.run`.** A driver ladder that escalates on `blocked`, repeated
  invalid actions, three actions in a row that change nothing on the page, the
  same action three times on the same page state, or a spent step budget, and verifies `done` with your `success` check.
- **`createBrowserTool`.** One `browser` tool with a `command` discriminator
  (`observe`, `act`, `press`, `scroll`, `navigate`, `tabs`, `screenshot`,
  `run`), with the schema narrowed to the commands you allow.
- **Keys and a vision fallback.** `press` sends key chords (`Enter`,
  `Escape`, arrows, `Shift+Tab`, `Control+a`) to the focused element.
  `clickAt` clicks a point of the tab's latest screenshot, for what the element
  table cannot name. It skips the handle checks, so it only works on a
  screenshot taken since the last navigation.

## Start a browser

Any Chromium serving CDP works. Locally, start Chrome with its own profile
directory; Chrome 136 and later refuse remote debugging on your everyday
profile:

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.introspection/browser/default"
```

Inside an Introspection task, the platform's browser is at
`INTROSPECTION_TASK_BROWSER_CDP_URL`.

## Drive it yourself

Search DuckDuckGo and read the results. Every action goes to an element a
previous `observe` returned, by its `el_…` handle:

```ts
import { BrowserSession } from "@introspection-sdk/browser-agent";

const session = await BrowserSession.connect("http://127.0.0.1:9222", {
  allowedDomains: ["duckduckgo.com", "*.duckduckgo.com"],
});
await session.navigate({ url: "https://duckduckgo.com/" });

let page = await session.observe();
const box = page.elements.find(
  (e) => e.role === "searchbox" || e.role === "combobox",
)!;
await session.act({
  element: box.element,
  action: "type",
  text: "chrome devtools protocol",
});
const search = page.elements.find(
  (e) => e.role === "button" && /search/i.test(e.name),
)!;
await session.act({ element: search.element, action: "click" });

page = await session.observe();
const results = page.elements.filter((e) => e.role === "link").slice(0, 5);
console.log(results.map((r) => r.name));
```

## Hand a goal to the fast driver, with Claude as the fallback

`session.run` observes, asks a driver for one step, acts, and repeats. Jev decides the
routine steps in about a tenth of a second each; Claude takes over the steps
Jev is unsure of, and writes the text Jev asks to type. `success` checks the
page itself, so a run is never judged by the driver's own `done`:

```ts
import Anthropic from "@anthropic-ai/sdk";
import {
  BrowserSession,
  ClaudeDriver,
  GatedDriver,
  DecisionDriver,
  jevModel,
} from "@introspection-sdk/browser-agent";

const session = await BrowserSession.connect("http://127.0.0.1:9222", {
  allowedDomains: ["en.wikipedia.org"],
});
await session.navigate({ url: "https://en.wikipedia.org/wiki/Main_Page" });

const claude = new ClaudeDriver({ client: new Anthropic() });
const jev = new DecisionDriver({
  models: [jevModel({ apiKey: process.env.TYPESAFE_API_KEY })],
  textDriver: claude,
});

const result = await session.run({
  goal: "Search Wikipedia for Chromium and open its article",
  drivers: [new GatedDriver(jev, claude)],
  success: (page) =>
    page.url.startsWith("https://en.wikipedia.org/wiki/Chromium"),
});
console.log(result.status, result.steps.length, `${result.elapsedMs} ms`);
```

Values the task already knows can skip the text model entirely:
`slots: { search: "Chromium" }` on the driver types `Chromium` into any field whose name contains "search".

`jevModel` calls Jev at TypeSafe directly. `models` takes any decision models, in
order: a failed request moves to the next, and later steps stay there. Each entry
says how to ask one model, so a host can route it through its own client:

```ts
new DecisionDriver({
  models: [{ provider: "openrouter", model: "typesafe/jev-1.14", ask }],
});
```

Put `new ClaudeDriver({ client, vision: true })` last in the ladder. That rung
sees a screenshot at every step and can answer with a key press or a click at
a point in the screenshot. `DecisionDriver` can also choose
Enter and Escape.

`ClaudeDriver` takes an `@anthropic-ai/sdk` client you construct, so the
package does not depend on it. It defaults to `claude-opus-5` at `effort: low`
with server-side refusal fallbacks on (`refusalFallbacks: false` turns them
off).

## Telemetry

Every model call a driver makes is an OpenTelemetry GenAI client span, the
same shape `@introspection-sdk/introspection-pi` gives a Pi chat call, so
browser steps are counted and billed like any other model usage:

| Driver                   | Span                                                               | Usage recorded                                                                        |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `DecisionDriver`         | `decide {model}`, the entry's `provider`, one for each model tried | the usage the entry returns; for `jevModel`, tokens and the Jev version that answered |
| `ClaudeDriver`           | `chat {model}`, provider `anthropic`                               | input tokens (cache reads and writes included), output tokens, cache counts           |
| `OpenAICompatibleDriver` | `chat {model}`, provider `openai` or `provider`                    | input tokens (cached included once), output tokens, cached count                      |

Spans go to the global tracer provider, so an app that has set one up (the
Introspection runtime does) exports them with no further wiring, and they nest
under whatever span is active, such as the Pi tool call. `telemetry.tracer`
chooses another tracer; `telemetry.attributes` adds host attributes to every
span, which is how the runtime marks a managed call
(`{ "introspection.byok": false }`); `telemetry: false` turns a driver's spans
off, for a client that is already instrumented.

A call whose provider reported no input or output token count is marked
`introspection.usage.missing: true`, so usage that billing
would read as zero can be found rather than silently lost.

```ts
new DecisionDriver({
  models: [jevModel({ baseUrl })],
  telemetry: { attributes: () => ({ "introspection.byok": !managed }) },
});
```

## Performance and cost

The same three decisions on Wikipedia (type the query, pick the suggestion,
`done` on the article), with every driver given the same observation:

|                                          | Jev (`jev-latest`)                             | Claude (`claude-opus-5`)                | OpenAI (`gpt-5-mini`)           |
| ---------------------------------------- | ---------------------------------------------- | --------------------------------------- | ------------------------------- |
| What it sees                             | On-screen elements as JSON, and on-screen text | Whole page: element table and page text | Same as Claude                  |
| Input tokens, per step                   | 7,078 / 7,142 / 3,939                          | About 2,200 / 2,200 / 1,200             | About 1,900 / 1,900 / 900       |
| Output tokens, per step                  | 830 / 834 / 460                                | About 50 to 150, plus any thinking      | About 50 to 150, plus reasoning |
| Price per million tokens, input / output | $0.042 / free                                  | $5 / $25                                | $0.25 / $2                      |
| Cost of the three steps                  | $0.0008                                        | About $0.03 to $0.05                    | Under $0.01                     |

Jev's token counts are measured. The Claude and OpenAI figures are estimates
from the size of each request, so treat them as a lower bound. Prices are the
ones used for this comparison; check your provider's current ones.

- **Jev is the cheapest, although it reads the most.** Each request carries
  every candidate as JSON and answers a target for every operation at once. A
  decision took a median of 120 ms (p90 169 ms) on a separate hotel-booking
  test page. Claude and OpenAI were not timed.
- **Escalation bounds the cost.** `GatedDriver` sends a step to the stronger
  model only when Jev is unsure, and `session.run` moves to the next driver only
  when the current one is stuck. A run costs the Jev steps plus the escalated
  ones.
- **Reading only what is on screen matters most.** It cut Jev's input on the
  Wikipedia main page from 16,305 tokens to 7,078.

## Non-JavaScript clients

The page script is published as `dist/browser.v1.js`, with its SHA-256 in
`dist/browser.v1.js.sha256`, so other clients (the `introspection` CLI) can
embed exactly this build and call `window.__introspection.browser.v1` over
CDP.
