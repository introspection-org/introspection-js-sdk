import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

export default defineConfig({
  root: repoRoot,
  // Resolve the workspace's `@introspection-sdk/*` packages to their `src/`
  // entry points (instead of the published `dist/` artefacts) during tests.
  // Two effects:
  //   1. Coverage maps to src/ directly, no source-map round-trip needed.
  //   2. Tests pick up SDK source changes without a rebuild step in between.
  resolve: {
    alias: {
      // Longest specifier first: vitest matches string aliases by prefix, so
      // `.../otel` would otherwise swallow `.../otel/pi`.
      "@introspection-sdk/introspection-node/otel/pi": resolve(
        repoRoot,
        "packages/introspection-node/src/otel/pi.ts",
      ),
      "@introspection-sdk/introspection-node/otel": resolve(
        repoRoot,
        "packages/introspection-node/src/otel/index.ts",
      ),
      "@introspection-sdk/introspection-node": resolve(
        repoRoot,
        "packages/introspection-node/src/index.ts",
      ),
      "@introspection-sdk/browser-agent": resolve(
        repoRoot,
        "packages/introspection-browser-agent/src/index.ts",
      ),
      "@introspection-sdk/introspection-pi": resolve(
        repoRoot,
        "packages/introspection-pi/src/index.ts",
      ),
      "@introspection-sdk/introspection-browser/api": resolve(
        repoRoot,
        "packages/introspection-browser/src/api/index.ts",
      ),
      "@introspection-sdk/introspection-browser": resolve(
        repoRoot,
        "packages/introspection-browser/src/index.ts",
      ),
      "@introspection-sdk/types/logs": resolve(
        repoRoot,
        "packages/introspection-types/src/logs.ts",
      ),
      "@introspection-sdk/types": resolve(
        repoRoot,
        "packages/introspection-types/src/index.ts",
      ),
      "@introspection-sdk/aauth-access-server": resolve(
        repoRoot,
        "packages/introspection-aauth-access-server/src/index.ts",
      ),
      "@introspection-sdk/aauth-resource": resolve(
        repoRoot,
        "packages/introspection-aauth-resource/src/index.ts",
      ),
      "@introspection-sdk/aauth-protocol": resolve(
        repoRoot,
        "packages/introspection-aauth-protocol/src/index.ts",
      ),
      "@introspection-sdk/aauth-person-server": resolve(
        repoRoot,
        "packages/introspection-aauth-person-server/src/index.ts",
      ),
      "@introspection-sdk/http": resolve(
        repoRoot,
        "packages/introspection-http/src/index.ts",
      ),
    },
  },
  test: {
    globals: false,
    testTimeout: 60000, // 60s for API calls
    hookTimeout: 60000, // two Chromium starts, in tests/browser-agent
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup-env.ts"],
    // Each test FILE runs in its own forked process. OTel global state
    // (context manager, tracer provider, propagator) cannot leak across
    // files. Within a single file, tests share state — that's intentional
    // and the file's beforeEach / beforeAll is responsible for the reset.
    // `isolate: true` is the top-level form in Vitest 4 — older `poolOptions`
    // shape was removed (see https://vitest.dev/guide/migration#pool-rework).
    pool: "forks",
    isolate: true,
    // ── Coverage ───────────────────────────────────────────────────────
    //
    // Activated via `pnpm test:cov`. Reports the lines/branches/functions
    // actually exercised across the SDK source files (the `include` glob
    // intentionally excludes test files and dist artefacts). Reporters:
    //
    //   - text          stdout summary so CI logs show the pass/fail
    //   - json-summary  machine-readable for downstream gating
    //   - html          coverage/index.html for local inspection
    //
    // Thresholds are set to the baseline measured when this was wired up.
    // They are
    // **not aspirational**: their job is "don't regress". Raising them
    // happens in Phase 4 once new tests are written for the gap files.
    //
    // To skip coverage in normal runs use `pnpm test` (no --coverage flag).
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "html"],
      // No `all` flag: vitest 4 removed it. The v8 provider now enumerates
      // every file matching `include` by default, so an un-imported file
      // shows 0% rather than silently disappearing from the report — which
      // is exactly the visibility this coverage config exists for.
      // Resolved via the workspace's symlinks: pnpm wires
      // `@introspection-sdk/*` → `packages/*/dist/`, and SDK packages
      // emit `.js.map` files (see typescript-config/base.json sourceMap),
      // so v8 maps execution back to src/. Both src and dist are listed
      // so file enumeration matches whichever path the report shows.
      include: [
        "packages/introspection-node/src/**/*.ts",
        "packages/introspection-pi/src/**/*.ts",
        "packages/introspection-browser/src/**/*.ts",
        "packages/introspection-types/src/**/*.ts",
        "packages/introspection-http/src/**/*.ts",
        "packages/introspection-browser-agent/src/**/*.ts",
      ],
      exclude: [
        "**/*.test.ts",
        "**/*.d.ts",
        "**/dist/**",
        "**/node_modules/**",
        // Version constant — no logic to test.
        "**/version.ts",
      ],
      // POLICY: the gate is REPO-WIDE aggregate coverage across the `include`
      // packages (a "do not regress" floor), NOT a per-file or all-metrics-≥70
      // guarantee. Concretely: line/statement/function coverage are high (~85/84/86%)
      // and the dominant target; branch coverage is tracked but intentionally
      // lower (floor 76) since exhaustive branch coverage has steep
      // diminishing returns. Some individual files are still below 70% (e.g.
      // the DOM-only half of introspection-browser/src/client.ts, which needs
      // a browser harness).
      // If a stricter "every file ≥ X" policy is wanted, tighten this block.
      //
      // Phase 1 baseline:  statements 62.86%  branches 48.65%  functions 64.65%  lines 64.24%
      // Current measured:  statements 89.08%  branches 78.27%  functions 90.87%  lines 90.85%
      // Floors sit just under the measured values to leave a small margin.
      thresholds: {
        lines: 88,
        functions: 88,
        branches: 76,
        statements: 87,
      },
    },
  },
});
