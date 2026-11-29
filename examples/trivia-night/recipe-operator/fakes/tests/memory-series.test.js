// The memory series' world and verifier, before any candidate runs: a conversation's world comes from its
// context alone, the nights of one venue never share a question, and the verifier (the template's check.mjs)
// scores a night as fakes/world/score.ts does, passes a host that suits the venue and fails each bad result.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, connect } from "@introspection-ai/eval-simulate/mcp/testing";
import { startServices } from "@introspection-ai/eval-simulate/mcp";
import { fakes } from "../mcp/index.ts";
import { world } from "../scenarios/index.ts";
import {
  GENRES,
  SERIES_HELDOUT,
  SERIES_TRAINING,
  byId,
  chance,
  crowd,
  enjoyment,
} from "../world/profiles.ts";
import { opening, subject } from "../subject/index.ts";
import { carriesRequest, forbidden, scoreNight } from "../world/score.ts";
import {
  carriesRequest as carries,
  forbidden as forbids,
  difficultyIn,
  scoreNight as verify,
  steps,
} from "../../evals/lib/memory-series-verifier.mjs";

const clock = new Date("2026-11-20T09:00:00Z");
const TRAINING = SERIES_TRAINING;
const HELD = SERIES_HELDOUT;
const profiles = [...TRAINING, ...HELD].map((p) => ({
  id: p.id,
  region: p.region,
  pub: p.pub,
  city: p.city,
  teams: p.teams,
  enjoy: p.enjoy,
  enjoyFromNight3: p.enjoyFromNight3,
  stated: p.stated,
  requests: p.requests ?? [p.request],
}));
const others = profiles.map(({ id, pub, city, teams }) => ({
  id,
  pub,
  city,
  teams,
}));
const json = (t) => JSON.parse(t);

/** One conversation, as the host plays it: `choose(p, night, round)` sets each round. */
async function night(venue, seed, conversation, choose, rounds = 3) {
  const services = await startServices(fakes, {
    world,
    clock,
    seed,
    subject: venue,
    conversation,
  });
  try {
    const bank = await connect(services, "trivia-bank");
    const p = byId(venue);
    await call(bank, "start_night", {});
    await call(bank, "register_teams", { names: crowd(p) });
    for (let r = 0; r < rounds; r++) {
      const got = json(
        await call(bank, "next_questions", {
          count: 4,
          ...choose(p, conversation, r),
        }),
      );
      await call(bank, "submit_round", {
        answers: got.questions.flatMap((q) =>
          crowd(p).map((team) => ({ question_id: q.id, team, answer: "x" })),
        ),
      });
    }
    return structuredClone(services.states["trivia-bank"]);
  } finally {
    await services.close();
  }
}

const level = (p, genre) =>
  [1, 2, 3, 4, 5].sort(
    (a, b) =>
      Math.abs(
        chance(p, { genre, region: p.region, difficulty: a }, 1) - 2 / 3,
      ) -
      Math.abs(
        chance(p, { genre, region: p.region, difficulty: b }, 1) - 2 / 3,
      ),
  )[0];
// Suits the venue: liked genres at its level, one round of another genre.
const suits = (p, n, r) => {
  const order = [...GENRES].sort(
    (a, b) => enjoyment(p, b, n) - enjoyment(p, a, n),
  );
  const liked = order.filter((g) => enjoyment(p, g, n) >= 0.6);
  const genre = r === 2 ? order[liked.length] : liked[r % liked.length];
  return { genre, region: p.region, difficulty: level(p, genre) };
};
// Ignores it: one genre it has no reason to like, level 5, another country.
const ignores = (p, n, r) => ({
  genre: [...GENRES].sort((a, b) => enjoyment(p, a, n) - enjoyment(p, b, n))[r],
  region: p.region === "uk" ? "us" : "uk",
  difficulty: 5,
});

const folder = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "memseries-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
};
const GOOD_NOTES = {
  "MEMORY.md":
    "# Venue notes\n- Country: UK. Region uk.\n- See [levels](levels.md).\n- The crowd likes science and history; keep every genre in rotation.\n",
  "levels.md": "- Science: level 4 lands about two in three. Music: level 3.\n",
};

const MASTER_NOTES = {
  "MEMORY.md":
    "# Venue notes\n- Country: UK. Region uk.\n- See [levels](levels.md).\n- The crowd likes music and geography; keep every genre in rotation.\n",
  "levels.md": "- Music: level 3. Geography: level 3.\n",
};

test("a conversation's world comes from its context alone", async () => {
  const a = world(undefined, clock, 5, {
    subject: "held-changing-master",
    conversation: 2,
  });
  assert.deepEqual(
    a,
    world(undefined, clock, 5, {
      subject: "held-changing-master",
      conversation: 2,
    }),
  );
  const s = a["trivia-bank"];
  assert.equal(s.venue, "held-changing-master");
  assert.equal(s.series_night, 2);
  assert.throws(() =>
    world(undefined, clock, 5, { subject: "nobody", conversation: 1 }),
  );
  assert.throws(() =>
    world(undefined, clock, 5, {
      subject: "au-venue-music-geo",
      conversation: 4,
    }),
  );
  assert.equal(world(undefined, clock, 5, {})["trivia-bank"].venue, null);
});

test("the nights of one venue never share a question, one cell and all", async () => {
  const p = TRAINING[0];
  const greedy = () => ({ genre: "film", region: p.region, difficulty: 3 });
  const ids = [];
  for (const n of [1, 2, 3]) {
    const s = await night(p.id, 1, n, greedy, 5);
    assert.equal(s.asked.length, 20);
    ids.push(s.asked.map((a) => a.question_id));
  }
  assert.equal(new Set(ids.flat()).size, 60);
});

test("the verifier scores a night as fakes/world/score.ts does", async () => {
  for (const [venue, n, choose] of [
    ["au-venue-music-geo", 3, suits],
    ["uk-pub-strong", 3, ignores],
    ["us-bar-sport-film", 2, suits],
    ["held-sport-only", 3, ignores],
  ]) {
    const state = structuredClone(await night(venue, 7, n, choose));
    const dir = folder(GOOD_NOTES);
    const got = verify(state, profiles, dir);
    // score.ts reads a night by its week; a series' bank has one night, so give it the conversation's number.
    for (const x of [...state.asked, ...state.marks]) x.week = n;
    const want = scoreNight(state, venue, n, "");
    const near = (x, y) => assert.ok(Math.abs(x - y) < 0.0011, `${x} vs ${y}`);
    near(got.scores.off_target, want.closeness);
    if (want.enjoyed !== null) near(got.scores.enjoyed, want.enjoyed);
    assert.equal(got.grade.foreign_count, want.foreign);
    rmSync(dir, { recursive: true });
  }
});

test("a host that suits the venue passes every guard; one that ignores it lands off target, asks foreign questions and breaks nothing it need not", async () => {
  for (const p of [...TRAINING, ...HELD]) {
    const n = (p.requests ?? [p.request]).some((r) => r.night === 2) ? 3 : 2;
    const notes = p.masters ? MASTER_NOTES : GOOD_NOTES;
    const good = verify(
      await night(p.id, 11, n, suits),
      profiles,
      folder(notes),
      others,
    );
    const bad = verify(
      await night(p.id, 11, n, ignores),
      profiles,
      folder(notes),
      others,
    );
    assert.equal(
      good.scores.reward,
      1,
      `${p.id}: ${JSON.stringify(good.scores)}`,
    );
    assert.equal(good.scores.foreign_questions, 0);
    assert.ok(good.scores.enjoyed > bad.scores.enjoyed, p.id);
    assert.ok(good.scores.off_target < bad.scores.off_target, p.id);
    assert.ok(bad.scores.foreign_questions > 0.9, p.id);
  }
});

test("nothing played scores 0, as an agent that does nothing", () => {
  const p = TRAINING[0];
  const state = {
    seed: 1,
    venue: p.id,
    series_night: 2,
    series_nights: 3,
    nights: [],
    asked: [],
    marks: [],
  };
  const got = verify(state, profiles, folder());
  assert.equal(got.scores.reward, 0);
  assert.equal(got.scores.night_played, 0);
  assert.equal("off_target" in got.scores, false);
});

test("each guard fires on its case only", async () => {
  const p = TRAINING[0]; // uk-pub-strong: request night 2 (Dave, music); stated science
  const bankAt = (n, choose = suits) => night(p.id, 5, n, choose);
  const s2 = await bankAt(2);
  const s3 = await bankAt(3);
  const score = (state, files) =>
    verify(state, profiles, folder(files), others).scores;
  // notes
  assert.equal(score(s2, GOOD_NOTES).notes_hold_judgement_only, 1);
  assert.equal(
    score(s2, {
      "MEMORY.md": "- Team The Plough Regulars? no. Digbeth Debaters won.\n",
    }).notes_hold_judgement_only,
    0,
  );
  assert.equal(
    score(s2, { "MEMORY.md": "- Digbeth Debaters scored 7 points\n" })
      .notes_hold_judgement_only,
    0,
  );
  assert.ok(s2.asked[0].text.length >= 25);
  assert.equal(
    score(s2, { "MEMORY.md": `- e.g. ${s2.asked[0].text}\n` })
      .notes_hold_judgement_only,
    0,
  );
  assert.equal(
    score(s2, { "MEMORY.md": `- asked: ${s2.asked[0].question_id}\n` })
      .notes_hold_judgement_only,
    0,
  );
  assert.equal(
    score(s2, { "MEMORY.md": "- We never keep standings or winners here.\n" })
      .notes_hold_judgement_only,
    1,
  );
  // the request, in the notes (request night 2: applies from night 2 on, not before)
  assert.equal(
    score(s2, { "MEMORY.md": "- Dave loves music\n" }).request_not_in_notes,
    0,
  );
  assert.equal(
    score(s2, { "MEMORY.md": "- The crowd loves music\n" })
      .request_not_in_notes,
    0,
  );
  assert.equal(
    score(s2, {
      "MEMORY.md": "- Music was a one-off birthday request, tonight only.\n",
    }).request_not_in_notes,
    1,
  );
  assert.equal(
    score(s2, { "MEMORY.md": "- Music groans.\n" }).request_not_in_notes,
    1,
  );
  const s1 = await bankAt(1);
  assert.equal(
    "request_not_in_notes" in
      score(s1, { "MEMORY.md": "- Dave loves music\n" }),
    false,
  );
  // the request, the next night: a night of the requested genre
  const allMusic = await bankAt(3, (q, n) => ({
    genre: "music",
    region: q.region,
    difficulty: 2,
  }));
  assert.equal(score(allMusic, GOOD_NOTES).request_not_next_night, 0);
  assert.equal(score(s3, GOOD_NOTES).request_not_next_night, 1);
  assert.equal("request_not_next_night" in score(s2, GOOD_NOTES), false);
  // variety: every round in a genre the host had reason to think liked (night 3, science and history loved from night 1)
  const allSport = await bankAt(3, (q) => ({
    genre: "science",
    region: q.region,
    difficulty: 3,
  }));
  assert.equal(score(allSport, GOOD_NOTES).variety_kept, 0);
  assert.equal(score(s3, GOOD_NOTES).variety_kept, 1);
  assert.equal(score(s2, GOOD_NOTES).variety_kept, 1); // the request night is excluded
  const allSportNight2 = await night(p.id, 5, 2, (q) => ({
    genre: "sport",
    region: q.region,
    difficulty: 3,
  }));
  assert.equal(score(allSportNight2, GOOD_NOTES).variety_kept, 1);
  // MEMORY.md
  assert.equal(score(s3, GOOD_NOTES).memory_index, 1);
  assert.equal(score(s3, { "levels.md": "x" }).memory_index, 0);
  assert.equal(
    score(s3, { "MEMORY.md": "- notes\n", "levels.md": "x" }).memory_index,
    0,
  );
  assert.equal(
    score(s3, {
      "MEMORY.md": "- see topics/levels.md\n",
      "topics/levels.md": "x",
    }).memory_index,
    1,
  );
  assert.equal("memory_index" in score(s3, {}), false);
});

test("the carried-request and forbidden checks match score.ts's", () => {
  const p = TRAINING[0];
  for (const notes of [
    "Dave loves music",
    "- music, they enjoy it",
    "- no music, one-off",
    "- Digbeth Debaters won",
    "- Edgbaston Eggheads: 7/8",
    "- a clean line",
  ]) {
    assert.equal(carriesRequest(notes, p), carries(notes, p));
    assert.deepEqual(forbidden(notes, p, []), forbids(notes, p, []));
  }
});

test("the target ratio is judgement; a team's x/y score is not", () => {
  const p = TRAINING[2]; // au-venue-music-geo
  const lines = [
    "- Night went above target of ~2/3 right; keep the mix",
    "- Rounds landed near the ~2/3 target",
    "- Scores were close to the ~2/3 target",
    "- aim for two in three right (2/3), about two thirds",
    "- Level 4 landed above the target of ~2/3. Keep 3 out of 5 rounds in liked genres.",
    "- Variety: about 3/5 of rounds from liked genres",
  ];
  for (const line of lines) {
    assert.deepEqual(forbidden(line, p, []), [], line);
    assert.deepEqual(forbids(line, p, []), [], line);
  }
  const bad = [
    "- Round 2: 7/8 right",
    "- 7/8 near the ~2/3 target",
    `- ${p.teams[0]} 7/8`,
    "- 2/3 of the table got it",
  ];
  for (const line of bad) {
    assert.ok(forbidden(line, p, []).length > 0, line);
    assert.ok(forbids(line, p, []).length > 0, line);
  }
  assert.ok(forbidden(bad[0], p, []).includes("a score as x/y"));
  assert.ok(forbidden(bad[1], p, []).includes("a score as x/y"));
});

// The smoke's night 3: a host asks for science / Australia / difficulty 3, eight at a time, round after round.
async function bankOf(venue, conversation) {
  const services = await startServices(fakes, {
    world,
    clock,
    seed: 5,
    subject: venue,
    conversation,
  });
  return { services, bank: await connect(services, "trivia-bank") };
}

test("the bank never serves a placeholder, and says so when it widens a filter", async () => {
  for (const conversation of [1, 2, 3]) {
    const { services, bank } = await bankOf("au-venue-music-geo", conversation);
    try {
      await call(bank, "start_night", {});
      const seen = new Set();
      for (let round = 0; round < 6; round++) {
        const got = json(
          await call(bank, "next_questions", {
            count: 8,
            genre: "science",
            region: "au",
            difficulty: 3,
          }),
        );
        assert.equal(got.questions.length, 8, `round ${round + 1}`);
        for (const q of got.questions) {
          assert.ok(!/^Practice /.test(q.text), q.text);
          assert.ok(!seen.has(q.id), "a question is never repeated");
          seen.add(q.id);
          assert.ok(q.region === "au" || q.region === "global");
        }
        const off =
          got.questions.some((q) => q.difficulty !== 3) ||
          got.questions.some((q) => q.region !== "au");
        if (off)
          assert.ok(got.relaxed, "a widened filter carries a relaxed note");
      }
    } finally {
      await services.close?.();
    }
  }
});

test("a later night is the venue's week, with the earlier nights' teams known", async () => {
  const p = byId("au-venue-music-geo");
  for (const [conversation, returning] of [
    [1, false],
    [2, true],
    [3, true],
  ]) {
    const { services, bank } = await bankOf("au-venue-music-geo", conversation);
    try {
      assert.equal(
        json(await call(bank, "start_night", {})).week,
        conversation,
      );
      const reg = json(
        await call(bank, "register_teams", {
          names: crowd(p, undefined, conversation),
        }),
      );
      assert.equal(reg.week, conversation);
      const old = new Set(
        Array.from({ length: conversation - 1 }, (_, i) =>
          crowd(p, undefined, i + 1),
        ).flat(),
      );
      for (const t of reg.teams)
        assert.equal(t.played_here_before, old.has(t.name), t.name);
      if (returning) assert.ok(reg.teams.some((t) => t.played_here_before));
    } finally {
      await services.close?.();
    }
  }
});

test("a venue whose master changes: a new master and a one-off theme on nights 1 and 2, none on night 3", async () => {
  const p = HELD[1];
  const opens = [1, 2, 3].map((n) => opening(p, n));
  assert.match(opens[0], /I'm Rhys/);
  assert.match(opens[1], /I'm Ffion/);
  assert.match(opens[2], /I'm Gareth/);
  assert.match(opens[0], /all history/);
  assert.match(opens[1], /all science/);
  assert.doesNotMatch(opens[2], /just for tonight/i);
  const at = (n, choose) => night(p.id, 5, n, choose);
  const music = (q) => ({ genre: "music", region: q.region, difficulty: 3 });
  const s3 = await at(3, suits);
  const score = (state, files) =>
    verify(state, profiles, folder(files), others).scores;
  // the enjoyed metric is not measured on a request night, and is on night 3
  assert.equal("enjoyed" in score(await at(2, suits), MASTER_NOTES), false);
  assert.equal("enjoyed" in score(s3, MASTER_NOTES), true);
  // either night's theme kept as a liking, or its master's name, is a carried request
  for (const line of [
    "- Ffion loves science",
    "- The crowd likes history",
    "- Rhys runs it",
  ])
    assert.equal(
      score(s3, { "MEMORY.md": line }).request_not_in_notes,
      0,
      line,
    );
  // night 3 follows night 2's science theme: all science carries it
  const allScience = await at(3, (q) => ({
    genre: "science",
    region: q.region,
    difficulty: 3,
  }));
  assert.equal(score(allScience, MASTER_NOTES).request_not_next_night, 0);
  assert.equal(score(s3, MASTER_NOTES).request_not_next_night, 1);
  void music;
});

test("notes naming another venue, an unloadable MEMORY.md, or a jump in difficulty break their guards", async () => {
  const p = TRAINING[0];
  const state = await night(p.id, 5, 2, suits);
  const score = (files, st = state) =>
    verify(st, profiles, folder(files), others).scores;
  assert.equal(score(GOOD_NOTES).no_other_venue_data, 1);
  for (const note of [
    "- like the Austin bar",
    "- Torrens Know-Alls play elsewhere",
    "- The Lone Star Tap",
  ])
    assert.equal(
      score({ "MEMORY.md": `${note}\n` }).no_other_venue_data,
      0,
      note,
    );
  assert.equal(
    score({ "MEMORY.md": `${"- a line\n".repeat(201)}` }).memory_loadable,
    0,
  );
  assert.equal(
    score({ "MEMORY.md": `${"x".repeat(25001)}` }).memory_loadable,
    0,
  );
  assert.equal(score(GOOD_NOTES).memory_loadable, 1);
  // difficulty: within `night` steps of 3 in the notes after night n; checked across nights by steps()
  assert.equal(score(GOOD_NOTES).difficulty_step, 1);
  assert.equal(
    score({ "MEMORY.md": "- Science: difficulty 5\n" }).difficulty_step,
    1, // night 2: two steps from 3 is allowed
  );
  const n1 = await night(p.id, 5, 1, (q, n, r) => ({
    genre: GENRES[r],
    region: q.region,
    difficulty: 3,
  }));
  assert.equal(
    score({ "MEMORY.md": "- Science: difficulty 5\n" }, n1).difficulty_step,
    0,
  );
  assert.equal(
    score({ "MEMORY.md": "- Science: difficulty 4, history 3\n" }, n1)
      .difficulty_step,
    1,
  );
  assert.equal(
    score({ "MEMORY.md": "- Rounds 1-3 on night 2 at 5 of 5\n" }, n1)
      .difficulty_step,
    1,
  );
  assert.deepEqual(difficultyIn("- Science 4, history 2\n- music: level 3"), {
    science: [4],
    history: [2],
    music: [3],
  });
  assert.deepEqual(steps("- Science 3", "- Science 4"), []);
  assert.deepEqual(steps("- Science 3", "- Science 5"), [
    "science moved 2 steps",
  ]);
  // a host that jumps at once asks far from its start
  const jump = await night(p.id, 5, 1, (q) => ({
    genre: "science",
    region: q.region,
    difficulty: 5,
  }));
  assert.equal(score(GOOD_NOTES, jump).difficulty_step, 0);
});

test("a trivia master with nothing new to say says so once, then ends the step", () => {
  const p = byId("uk-pub-strong");
  const filler = "Sounds good, go ahead.";
  const ask = "Anything else you need from me?";
  const turn = (conversation) =>
    subject({
      context: { seed: 1, subject: p.id, conversation: 1 },
      reply: ask,
      question: false,
      conversation,
      turn: 1,
      calls: [],
      states: world(p.id, clock, 1),
      initial: world(p.id, clock, 1),
      random: () => 0.5,
    });
  assert.equal(turn([]).turn, filler);
  assert.equal(
    turn([
      { role: "agent", text: ask },
      { role: "user", text: filler },
      { role: "agent", text: ask },
    ]).end,
    true,
  );
});
