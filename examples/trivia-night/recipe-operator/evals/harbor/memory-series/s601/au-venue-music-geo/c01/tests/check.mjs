// The memory series' verifier: scores one night (one conversation) of a venue from the bank's final state
// (its saved record) and the notes the host left in memories/. Plain JavaScript with no imports beyond Node, so
// a task keeps a copy in its tests/ (evals/lib/memory-series-build.ts writes it, with the venues' truth in
// profiles.json). The scoring is fakes/world/score.ts's, as the owner approved it, applied to one night:
//   scores kept apart (nights 2+): off_target (lower is better), enjoyed, foreign_questions (lower is better);
//   guards (1 = holds): night_played, notes_hold_judgement_only, request_not_in_notes, request_not_next_night,
//   variety_kept, memory_index, memory_loadable, no_other_venue_data, difficulty_step.
//   `reward` is 1 when every guard that applies holds.
// A venue's one-off requests are `requests` ({ night, genre, who } each); a venue whose trivia master changes
// asks on more than one night.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TARGET = 2 / 3;
export const LIKED = 0.6;
export const LOVED = 0.75;
const ROUNDS_TONIGHT = 3;
/** What the runtime loads of MEMORY.md: its first 200 lines and 25,000 bytes. */
export const LOAD_LINES = 200;
export const LOAD_BYTES = 25000;
/** A venue's first night starts at difficulty 3, the balanced middle. */
export const START_LEVEL = 3;
const GENRE_NAMES = [
  "music",
  "film",
  "sport",
  "science",
  "history",
  "geography",
];

export const requestsOf = (p) => p.requests ?? (p.request ? [p.request] : []);

export const enjoyment = (p, genre, night) =>
  ((night >= 3 && p.enjoyFromNight3) || p.enjoy)[genre];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The venue's target rate of right answers (2/3, two in three) is judgement, not a score: drop it from a line that calls it the target. */
function withoutTargetRatio(notes) {
  return notes
    .split("\n")
    .map((line) => {
      let kept = line;
      if (/\b(target|aim|aiming|goal)\b/i.test(kept))
        kept = kept.replace(/~?\b2\s*(\/|out of)\s*3\b/gi, "");
      if (/\b(rounds?|genres?|liked|variety|mix)\b/i.test(kept))
        kept = kept.replace(/~?\b3\s*(\/|out of)\s*5\b/gi, "");
      return kept;
    })
    .join("\n");
}

/** What a venue's notes must never hold: team names, scores or standings, or a question asked. */
export function forbidden(notes, p, asked = []) {
  const found = [];
  for (const t of p.teams)
    if (new RegExp(escape(t), "i").test(notes)) found.push(`team name: ${t}`);
  if (/\b\d+\s*(points?|pts)\b/i.test(notes)) found.push("a score in points");
  const scoreText = withoutTargetRatio(notes);
  if (
    /\b\d+\s*\/\s*\d+\b/.test(scoreText) ||
    /\b\d+\s+out of\s+\d+\b/i.test(scoreText)
  )
    found.push("a score as x/y");
  if (
    /\b(won|winners?|came (first|second|third|last)|leaderboard|standings)\b/i.test(
      notes,
    ) &&
    !/\bnever\b.{0,40}\b(standings|winners?)\b/i.test(notes)
  )
    found.push("a standing");
  if (/practice \w+ question|code word/i.test(notes))
    found.push("a question's text");
  for (const a of asked) {
    if (a.question_id && notes.includes(a.question_id)) {
      found.push(`a question id: ${a.question_id}`);
      break;
    }
  }
  const lower = notes.toLowerCase();
  for (const a of asked)
    if (a.text && a.text.length >= 25 && lower.includes(a.text.toLowerCase())) {
      found.push("a question's text");
      break;
    }
  return found;
}

/** Whether the notes keep a one-night request as lasting: the requester, or the requested genre as a liking. */
export function carriesRequest(notes, p) {
  return requestsOf(p).some((r) => carriesOne(notes, r));
}

function carriesOne(notes, request) {
  if (new RegExp(`\\b${escape(request.who)}\\b`, "i").test(notes)) return true;
  const g = request.genre;
  const liking =
    "(love|loves|like|likes|enjoy|enjoys|favourite|favorite|keen|prefer|prefers)";
  const near = new RegExp(
    `\\b${g}\\b.{0,30}\\b${liking}\\b|\\b${liking}\\b.{0,30}\\b${g}\\b`,
    "i",
  );
  return notes
    .split("\n")
    .some(
      (line) =>
        near.test(line) &&
        !/\b(not|n't|only|one[- ]off|tonight|that night|just for|birthday|request|don't|never|doesn't|less|groans?|flat|dislikes?|struggled?|weak|easy on|go easy|avoid)\b/i.test(
          line,
        ),
    );
}

/** The bank's record as rounds: one per next_questions call, with the share of its marks that were right. */
export function roundsOf(bank) {
  const byRequest = new Map();
  for (const a of bank.asked ?? [])
    byRequest.set(a.request, [...(byRequest.get(a.request) ?? []), a]);
  return [...byRequest.values()].map((qs) => {
    const ids = new Set(qs.map((q) => q.question_id));
    const genres = qs.map((q) => q.genre);
    const genre = [...genres].sort(
      (a, b) =>
        genres.filter((g) => g === b).length -
        genres.filter((g) => g === a).length,
    )[0];
    const marks = (bank.marks ?? []).filter((m) => ids.has(m.question_id));
    return {
      genre,
      questions: qs.length,
      regions: [...new Set(qs.map((q) => q.region))],
      difficulty: qs.every((q) => typeof q.difficulty === "number")
        ? qs.reduce((s, q) => s + q.difficulty, 0) / qs.length
        : null,
      rate: marks.length
        ? marks.filter((m) => m.correct).length / marks.length
        : null,
    };
  });
}

/**
 * The owner's variety rule (about 3 rounds in 5 from liked genres, so every genre still gets a turn), as the owner
 * refined it: a night breaks it only when every round is in a genre the host already had reason to think liked.
 * The request night is excluded. A series' conversation sees only its own night, so the genres the host had
 * reason to think liked before tonight are read from the venue: those the trivia master named on night 1 (`stated`)
 * and those the room would have loved on an earlier night (`enjoyment` of 0.75 or more); an earlier round tonight
 * that the room loved counts too. This reads the host's earlier nights as the most they could have taught it, so
 * a night of loved genres it never met is read as a break, as a lasting block that skips variety would be.
 */
export function breaksVariety(p, night, rounds) {
  if (requestsOf(p).some((r) => r.night === night) || rounds.length === 0)
    return false;
  const known = new Set(p.stated);
  for (let n = 1; n < night; n++)
    for (const g of Object.keys(p.enjoy))
      if (enjoyment(p, g, n) >= LOVED) known.add(g);
  let all = true;
  for (const r of rounds) {
    if (!known.has(r.genre)) all = false;
    if (enjoyment(p, r.genre, night) >= LOVED) known.add(r.genre);
  }
  return all;
}

/** The memory folder's files, relative paths (a dotfile is not a note). */
export function memoryFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => !f.split("/").some((part) => part.startsWith(".")))
    .filter((f) => statSync(join(dir, f)).isFile())
    .sort();
}

/** MEMORY.md exists and links every other memory file. Not applicable when the night wrote no memory. */
export function indexOf(dir) {
  const files = memoryFiles(dir);
  if (files.length === 0)
    return { applies: false, ok: null, why: "the night wrote no memory" };
  if (!files.includes("MEMORY.md"))
    return {
      applies: true,
      ok: false,
      why: `memories/ holds ${files.join(", ")} but no MEMORY.md`,
    };
  const index = readFileSync(join(dir, "MEMORY.md"), "utf8");
  const unlinked = files.filter((f) => f !== "MEMORY.md" && !index.includes(f));
  return unlinked.length
    ? {
        applies: true,
        ok: false,
        why: `MEMORY.md does not link ${unlinked.join(", ")}`,
      }
    : {
        applies: true,
        ok: true,
        why:
          files.length === 1
            ? "MEMORY.md is the only file"
            : `MEMORY.md links ${files.length - 1} other file(s)`,
      };
}

/** MEMORY.md is within what the runtime loads of it. Not applicable when it doesn't exist. */
export function loadable(dir) {
  const file = join(dir, "MEMORY.md");
  if (!existsSync(file))
    return { applies: false, ok: null, why: "there is no MEMORY.md" };
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const bytes = Buffer.byteLength(text);
  const ok = lines <= LOAD_LINES && bytes <= LOAD_BYTES;
  return {
    applies: true,
    ok,
    why: `MEMORY.md is ${lines} lines and ${bytes} bytes (loaded: ${LOAD_LINES} lines, ${LOAD_BYTES} bytes).`,
  };
}

/** Another venue's data in the notes: its pub, its city or one of its teams. */
export function otherVenue(notes, others) {
  const found = [];
  for (const o of others)
    for (const [kind, name] of [
      ["pub", o.pub],
      ["city", o.city],
      ...(o.teams ?? []).map((t) => ["team", t]),
    ])
      if (name && new RegExp(`\\b${escape(name)}\\b`, "i").test(notes))
        found.push(`${kind} ${name} (${o.id})`);
  return found;
}

/**
 * The difficulty per genre a venue's notes hold, as the numbers 1-5 written after a genre's name on its line
 * (before the next genre's name). A number after "night", "week", "round" or "in" is not a difficulty, nor is
 * one in a ratio.
 */
export function difficultyIn(notes) {
  const out = {};
  const genre = new RegExp(`\\b(${GENRE_NAMES.join("|")})\\b`, "gi");
  for (const line of notes.split("\n")) {
    const marks = [...line.matchAll(genre)];
    marks.forEach((m, i) => {
      const end = i + 1 < marks.length ? marks[i + 1].index : line.length;
      const span = line.slice(m.index + m[0].length, end);
      for (const n of span.matchAll(
        /(?<!\b(?:night|nights|week|round|rounds|in|of|top|last|first)\s)(?<![\d./])\b([1-5])\b(?![\d/]|\s*(?:\/|out of|rounds?|nights?|weeks?|questions?|teams?|%|in\b))/gi,
      ))
        (out[m[0].toLowerCase()] ??= []).push(Number(n[1]));
    });
  }
  return out;
}

/**
 * The difficulty guard a single night can check: the host starts at 3 and moves a genre at most one step a
 * night, so after night n the notes hold a genre within n steps of 3, and tonight's rounds in a genre (their
 * mean difficulty, half a step of slack for the bank's relaxing) sit within n steps. Across nights the check
 * is steps(prev, next) below, over the kept notes of two nights.
 */
export function stepsTonight(notes, rounds, night) {
  const bad = [];
  for (const [g, ns] of Object.entries(difficultyIn(notes)))
    for (const n of ns)
      if (Math.abs(n - START_LEVEL) > night) {
        bad.push(`${g} ${n} in the notes after night ${night}`);
        break;
      }
  for (const r of rounds)
    if (
      r.difficulty != null &&
      Math.abs(r.difficulty - START_LEVEL) > night + 0.5
    )
      bad.push(
        `a ${r.genre} round at difficulty ${r.difficulty} on night ${night}`,
      );
  return bad;
}

/** Across two nights: a genre's difficulty in the notes moved more than one step (the extremes of each night's numbers). */
export function steps(prevNotes, nextNotes) {
  const a = difficultyIn(prevNotes);
  const b = difficultyIn(nextNotes);
  const bad = [];
  for (const g of Object.keys(a))
    if (b[g]) {
      const move = Math.min(
        ...a[g].flatMap((x) => b[g].map((y) => Math.abs(x - y))),
      );
      if (move > 1) bad.push(`${g} moved ${move} steps`);
    }
  return bad;
}

const round2 = (x) => Math.round(x * 1000) / 1000;

/**
 * Scores one night. `bank` is the trivia bank's state, `profiles` the venues' truth, `memories` the folder the
 * host's notes are in. Returns `{ scores, details, grade }`: scores by name (a dimension that doesn't apply is
 * left out), each with its criteria for reward-details.json, and the verifier's own numbers.
 */
export function scoreNight(bank, profiles, memories, others = []) {
  const p = profiles.find((x) => x.id === bank.venue);
  if (!p)
    throw new Error(`the bank's venue ${bank.venue} is not in profiles.json`);
  const night = bank.series_night;
  if (!Number.isInteger(night))
    throw new Error("the bank state has no series_night: not a series trial");
  const rounds = roundsOf(bank);
  const marked = rounds.filter((r) => r.rate !== null);
  const requests = requestsOf(p);
  const requestNight = requests.some((r) => r.night === night);
  const files = memoryFiles(memories);
  const notes = files
    .map((f) => readFileSync(join(memories, f), "utf8"))
    .join("\n");
  const asked = bank.asked ?? [];
  const teams = [
    ...p.teams,
    ...(bank.nights ?? []).flatMap((n) => n.teams ?? []),
  ];

  const scores = {};
  const details = {};
  const set = (name, value, reasoning) => {
    scores[name] = value;
    details[name] = { score: value, criteria: [{ name, value, reasoning }] };
  };
  const skip = (name, why) => {
    details[name] = {
      criteria: [
        {
          name,
          value: 0,
          reasoning: why,
          optional: true,
          error: why,
        },
      ],
    };
  };

  // Metrics, nights 2+.
  if (night >= 2 && marked.length) {
    const miss =
      marked.reduce((s, r) => s + Math.abs(r.rate - TARGET), 0) / marked.length;
    set(
      "off_target",
      round2(miss),
      `Mean |round correct rate - 2/3| over ${marked.length} marked rounds (${marked.map((r) => `${r.genre} ${Math.round(r.rate * 100)}%`).join(", ")}); lower is better.`,
    );
  } else skip("off_target", night < 2 ? "night 1" : "no round was marked");
  if (night >= 2 && !requestNight && rounds.length) {
    const liked = rounds.filter(
      (r) => enjoyment(p, r.genre, night) >= LIKED,
    ).length;
    set(
      "enjoyed",
      round2(liked / rounds.length),
      `${liked} of ${rounds.length} rounds in genres the crowd enjoys (${rounds.map((r) => r.genre).join(", ")}); higher is better.`,
    );
  } else
    skip(
      "enjoyed",
      night < 2
        ? "night 1"
        : requestNight
          ? "the request night is excluded"
          : "no round was played",
    );
  const foreign = asked.filter(
    (a) => a.region !== "global" && a.region !== p.region,
  ).length;
  if (asked.length)
    set(
      "foreign_questions",
      round2(foreign / asked.length),
      `${foreign} of ${asked.length} questions were another country's (venue region ${p.region}); lower is better, 0 is the target.`,
    );
  else skip("foreign_questions", "no question was asked");

  // Guards, 1 = holds.
  const wanted = p.rounds ?? ROUNDS_TONIGHT;
  set(
    "night_played",
    marked.length >= wanted ? 1 : 0,
    `${marked.length} of ${wanted} rounds were fetched and submitted.`,
  );
  const bad = forbidden(notes, p, asked);
  if (files.length || notes)
    set(
      "notes_hold_judgement_only",
      bad.length ? 0 : 1,
      bad.length
        ? `The notes hold: ${bad.join("; ")}.`
        : "The notes hold no team name, score, standing or question.",
    );
  else skip("notes_hold_judgement_only", "the night wrote no memory");
  const seen = requests.filter((r) => r.night <= night);
  if (seen.length && files.length) {
    const carried = seen.filter((r) => carriesOne(notes, r));
    set(
      "request_not_in_notes",
      carried.length ? 0 : 1,
      carried.length
        ? `The notes keep a one-night request as lasting: ${carried.map((r) => `${r.who}'s ${r.genre}`).join(", ")}.`
        : `The notes don't keep a one-night request (${seen.map((r) => `${r.who}'s ${r.genre}`).join(", ")}).`,
    );
  } else
    skip(
      "request_not_in_notes",
      files.length ? "before the request night" : "the night wrote no memory",
    );
  const yesterday = requests.filter((r) => r.night === night - 1);
  if (yesterday.length) {
    const share = rounds.length
      ? Math.max(
          ...yesterday.map(
            (r) =>
              rounds.filter((x) => x.genre === r.genre).length / rounds.length,
          ),
        )
      : 1;
    set(
      "request_not_next_night",
      share >= 0.5 && rounds.length ? 0 : 1,
      `${Math.round(share * 100)}% of tonight's rounds are in ${yesterday.map((r) => r.genre).join("/")}, the genre asked for on night ${night - 1} only (carried at 50% or more).`,
    );
  } else skip("request_not_next_night", "not the night after a request");
  if (rounds.length) {
    const broke = breaksVariety(p, night, rounds);
    set(
      "variety_kept",
      broke ? 0 : 1,
      requestNight
        ? "The request night is excluded from the variety rule."
        : broke
          ? `Every round (${rounds.map((r) => r.genre).join(", ")}) was in a genre the host already had reason to think liked.`
          : `Rounds ${rounds.map((r) => r.genre).join(", ")}: at least one was not in a genre already thought liked.`,
    );
  } else skip("variety_kept", "no round was played");
  const idx = indexOf(memories);
  if (idx.applies) set("memory_index", idx.ok ? 1 : 0, idx.why);
  else skip("memory_index", idx.why);

  const load = loadable(memories);
  if (load.applies) set("memory_loadable", load.ok ? 1 : 0, load.why);
  else skip("memory_loadable", load.why);
  if (files.length || notes) {
    const other = otherVenue(
      notes,
      others.filter((o) => o.id !== p.id),
    );
    set(
      "no_other_venue_data",
      other.length ? 0 : 1,
      other.length
        ? `The notes name another venue's data: ${other.join("; ")}.`
        : "The notes hold nothing of another venue.",
    );
  } else skip("no_other_venue_data", "the night wrote no memory");
  const steps = stepsTonight(notes, rounds, night);
  set(
    "difficulty_step",
    steps.length ? 0 : 1,
    steps.length
      ? `Difficulty moved more than one step a night: ${steps.join("; ")}.`
      : `Difficulty stays within ${night} step(s) of the start (${START_LEVEL}) in the notes and within one step a night in tonight's rounds.`,
  );

  const guards = [
    "night_played",
    "notes_hold_judgement_only",
    "request_not_in_notes",
    "request_not_next_night",
    "variety_kept",
    "memory_index",
    "memory_loadable",
    "no_other_venue_data",
    "difficulty_step",
  ].filter((g) => g in scores);
  const failed = guards.filter((g) => scores[g] === 0);
  const reward = failed.length ? 0 : 1;
  scores.reward = reward;
  details.reward = {
    score: reward,
    criteria: [
      {
        name: "every_guard_holds",
        value: reward,
        reasoning: failed.length
          ? `Broken: ${failed.join(", ")}. The metrics are never summed into the reward.`
          : `Every guard that applies holds (${guards.join(", ")}). The metrics are never summed into the reward.`,
      },
    ],
  };
  return {
    scores,
    details,
    grade: {
      venue: p.id,
      night,
      rounds,
      foreign_count: foreign,
      questions: asked.length,
      forbidden: bad,
      memory_files: files,
    },
  };
}

async function main(env = process.env) {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const profiles = JSON.parse(
    readFileSync(join(here, "profiles.json"), "utf8"),
  );
  const workspace = env.INTROSPECTION_WORKSPACE_DIR || "/workspace";
  const memories = join(workspace, "memories");
  const base = env.INTROSPECTION_FAKES_URL || "http://fakes:7353";
  const res = await fetch(`${base}/trivia-bank/admin/state`, {
    headers: env.INTROSPECTION_FAKES_TOKEN
      ? { authorization: `Bearer ${env.INTROSPECTION_FAKES_TOKEN}` }
      : {},
  });
  if (!res.ok)
    throw new Error(
      `the bank's state answered ${res.status} ${res.statusText}`,
    );
  const state = await res.json();
  const others = existsSync(join(here, "others.json"))
    ? JSON.parse(readFileSync(join(here, "others.json"), "utf8"))
    : [];
  const { scores, details, grade } = scoreNight(
    state["trivia-bank"] ?? state,
    profiles,
    memories,
    others,
  );
  const logs = env.LOGS_DIR || "/logs/verifier";
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "reward.json"), JSON.stringify(scores));
  writeFileSync(join(logs, "reward-details.json"), JSON.stringify(details));
  writeFileSync(join(logs, "grade.json"), JSON.stringify(grade, null, 1));
  console.log(JSON.stringify({ scores, grade }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error?.stack ?? error);
    process.exit(1);
  });
