// Writes the memory series' task templates and specs from the venues' profiles, so the openings, the venues'
// truth (profiles.json) and the verifier in each template come from one place.
//
//   node evals/lib/memory-series-build.ts <run-folder> [--seeds 601,602] [--heldout-seeds 701,702,801,802]
//
// Writes evals/templates/memory-series (training venues) and evals/templates/memory-series-heldout, and
// <run-folder>/series.json and series-heldout.json for optimize-memory's series.ts. Run from the Recipe root.
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { opening } from "../../fakes/subject/script.ts";
import { SERIES_HELDOUT, SERIES_TRAINING } from "../../fakes/world/profiles.ts";

type Venue = (typeof SERIES_TRAINING)[number];
const TRAINING = SERIES_TRAINING;

const SERIES = "memory-series";
const NIGHTS = 3;
const args = process.argv.slice(2);
const run = args[0];
if (!run) throw new Error("usage: memory-series-build.ts <run-folder>");
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return (i >= 0 ? args[i + 1] : fallback).split(",").map(Number);
};
const seeds = flag("--seeds", "601,602");
const heldoutSeeds = flag("--heldout-seeds", "701,702,801,802");

const TASK = `schema_version = "1.1"

[metadata]
case = "C3"
contract = 1

[task]
name = "trivia-night/memory-series"
description = "C3, a new venue on its first night and its weeks two and three: one night of a venue's series: the host plays three rounds to the venue's simulated crowd and leaves notes in memories/"

[verifier]
timeout_sec = 120.0

[agent]
timeout_sec = 1200.0

[environment]
build_timeout_sec = 600.0
cpus = 1
memory_mb = 2048

[[artifacts]]
source = "/workspace/memories"
destination = "memories"
`;

const COMPOSE = `services:
  main:
    depends_on: [fakes]
    volumes:
      - fakes-verifier:/opt/fakes-verifier:ro
  fakes:
    build:
      context: ../../../../fakes
    environment:
      EVAL_SIMULATE_MANIFEST_DIR: /verifier
    volumes:
      - fakes-verifier:/verifier
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:7353/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))",
        ]
      interval: 1s
      retries: 20
volumes:
  fakes-verifier: {}
`;

const TEST_SH = `#!/bin/sh
# Scores the night from the bank's state and the notes in /workspace/memories; see check.mjs.
set -u
here=$(dirname "$0")
mkdir -p "\${LOGS_DIR:-/logs/verifier}"
node "$here/check.mjs"
`;

const keep = (p: Venue) => ({
  id: p.id,
  region: p.region,
  pub: p.pub,
  city: p.city,
  teams: p.teams,
  enjoy: p.enjoy,
  enjoyFromNight3: p.enjoyFromNight3,
  stated: p.stated,
  requests: p.requests ?? [p.request],
  ...(p.rounds ? { rounds: p.rounds } : {}),
});

function template(name: string, subjects: Venue[], others: Venue[]) {
  const dir = resolve("evals/templates", name);
  mkdirSync(join(dir, "tests"), { recursive: true });
  mkdirSync(join(dir, "environment"), { recursive: true });
  writeFileSync(join(dir, "task.toml"), TASK);
  writeFileSync(join(dir, "environment/docker-compose.yaml"), COMPOSE);
  writeFileSync(join(dir, "tests/test.sh"), TEST_SH);
  chmodSync(join(dir, "tests/test.sh"), 0o755);
  copyFileSync(
    resolve("evals/lib/memory-series-verifier.mjs"),
    join(dir, "tests/check.mjs"),
  );
  writeFileSync(
    join(dir, "tests/profiles.json"),
    JSON.stringify(subjects.map(keep), null, 1) + "\n",
  );
  // Other venues' identities, so the verifier can tell the notes hold none of them.
  writeFileSync(
    join(dir, "tests/others.json"),
    JSON.stringify(
      others.map(({ id, pub, city, teams }) => ({ id, pub, city, teams })),
      null,
      1,
    ) + "\n",
  );
  return `evals/templates/${name}`;
}

const spec = (
  heldOutRun: boolean,
  seedList: number[],
  path: string,
  subjects: Venue[],
) =>
  writeFileSync(
    resolve(run, heldOutRun ? "series-heldout.json" : "series.json"),
    JSON.stringify(
      {
        series: SERIES,
        heldOut: heldOutRun,
        seeds: seedList,
        conversations: NIGHTS,
        template: path,
        subjects: subjects.map((p) => ({
          name: p.id,
          openings: Array.from({ length: NIGHTS }, (_, i) => opening(p, i + 1)),
        })),
      },
      null,
      2,
    ) + "\n",
  );

mkdirSync(resolve(run), { recursive: true });
const held = SERIES_HELDOUT;
// A training notes file may hold nothing of another training venue; a held-out one nothing of any other venue.
// The held-out venues' data is never in the training template.
spec(false, seeds, template(SERIES, TRAINING, TRAINING), TRAINING);
spec(
  true,
  heldoutSeeds,
  template(`${SERIES}-heldout`, held, [...held, ...TRAINING]),
  held,
);
