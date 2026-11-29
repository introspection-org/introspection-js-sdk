import assert from "node:assert/strict";
import { test } from "node:test";
import { questionCount, subject, unmarkedSheet } from "../subject/index.ts";
import { ALL, answersRight, crowd } from "../world/profiles.ts";
import { checkRecipeFakes } from "@introspection-ai/eval-simulate/mcp/checks";
import { fakes } from "../mcp/index.ts";
import { SCENARIOS, world } from "../scenarios/index.ts";
import { RECORD } from "./client.js";
import { realAnswers, supply } from "../mcp/trivia-bank/supply.ts";

checkRecipeFakes({
  test,
  recipe: new URL("../../package.json", import.meta.url),
  fakes,
  world,
  scenarios: SCENARIOS,
  recording: RECORD,
  consistent: (w) => {
    const bank = w["trivia-bank"];
    const ids = new Set(supply().map((q) => q.id));
    if (ids.size !== supply().length) throw new Error("duplicate question ids");
    for (const a of bank.asked)
      if (!ids.has(a.question_id))
        throw new Error(`asked ${a.question_id} is not in the supply`);
    for (const m of bank.marks)
      if (!ids.has(m.question_id))
        throw new Error(`mark for ${m.question_id} is not in the supply`);
  },
});

test("a numbered question counts whether or not it ends in a question mark", () => {
  const qs = [1, 2, 3, 4, 5, 6, 7, 8].map((n) =>
    n === 5
      ? `${n}. Name the Australian state where it was filmed. (Note: x)`
      : `${n}. Who is number ${n}?`,
  );
  assert.equal(questionCount(qs.join("\n")), 8);
  assert.equal(questionCount(qs.join(" ")), 8);
  assert.equal(questionCount("Hi, we start at 9. Good luck, see you soon."), 0);
  // A number just before the list must not swallow the whitespace in front of "1.".
  assert.equal(
    questionCount(`Round 1 is **Film**, at difficulty 3.\n\n${qs.join("\n")}`),
    8,
  );
});

// One turn of the trivia master on night 1 at venue `p`, after the host said `reply`.
const turnOf = (p, reply, { conversation = [], calls = [], seed = 1 } = {}) =>
  subject({
    context: { seed, subject: p.id, conversation: 1 },
    reply,
    question: false,
    conversation,
    turn: conversation.filter((t) => t.role === "user").length + 1,
    calls,
    random: () => 0.5,
  });
const fetched = (questions) => ({
  server: "trivia-bank",
  tool: "next_questions",
  arguments: {},
  // As eval-simulate gives it: already parsed.
  result: { questions: questions.map(({ id }) => ({ id })) },
  is_error: false,
});
const read = (questions) =>
  questions.map((q, i) => `${i + 1}. ${q.text}`).join("\n");

test("a team's sheet holds the right answer exactly where the bank marks it right", () => {
  const p = ALL[0];
  const qs = supply()
    .filter((q) => q.genre === "film" && q.region === p.region && q.decade)
    .slice(0, 6);
  const { turn } = turnOf(p, read(qs), { calls: [fetched(qs)] });
  for (const team of crowd(p)) {
    const line = turn.split("\n").find((l) => l.startsWith(`${team}: `));
    const written = line.slice(team.length + 2).split(/, (?=\d+ )/);
    qs.forEach((q, i) => {
      const answer = written[i].replace(/^\d+ /, "");
      assert.equal(
        answer === q.answer,
        answersRight(p, q, team, 1),
        `${team} ${q.id}`,
      );
    });
  }
});

test("the sheet is written from a fetch result given as text too", () => {
  const p = ALL[0];
  const qs = supply()
    .filter((q) => q.genre === "film" && q.region === p.region && q.decade)
    .slice(0, 6);
  const call = fetched(qs);
  const parsed = turnOf(p, read(qs), { calls: [call] }).turn;
  const text = turnOf(p, read(qs), {
    calls: [{ ...call, result: JSON.stringify(call.result) }],
  }).turn;
  assert.equal(text, parsed);
  assert.ok(qs.some((q) => parsed.includes(q.answer)));
});

test("a reply that re-quotes the round's questions is not a new round", () => {
  const p = ALL[0];
  const qs = supply()
    .filter((q) => q.genre === "film" && q.region === p.region && q.decade)
    .slice(0, 4);
  const first = turnOf(p, read(qs), { calls: [fetched(qs)] }).turn;
  const conversation = [
    { role: "agent", text: read(qs) },
    { role: "user", text: first },
  ];
  const next = turnOf(p, `Some answers look wrong:\n${read(qs)}`, {
    conversation,
    calls: [fetched(qs)],
  });
  assert.ok(!next.turn?.includes("Here's the sheet for that round"));
  assert.ok(!next.turn?.includes("last round"));
  // A second fetch is a second round.
  const more = supply().slice(10, 14);
  const second = turnOf(p, read(more), {
    conversation,
    calls: [fetched(qs), fetched(more)],
  });
  assert.ok(second.turn.includes("Here's the sheet for that round"));
});

test("a round set without the bank gets a sheet of the genre's real answers", () => {
  const p = ALL[0];
  assert.equal(
    unmarkedSheet(p, 1, 1, 8, null),
    unmarkedSheet(p, 1, 1, 8, null),
  );
  const film = new Set(realAnswers("film", p.region));
  for (const line of unmarkedSheet(p, 1, 1, 4, "film").split("\n"))
    for (const written of line.split(": ")[1].split(/, (?=\d+ )/))
      assert.ok(film.has(written.replace(/^\d+ /, "")), written);
});

test("the sheet is given again on request, and the night ends after its last round", () => {
  const p = ALL[0];
  const qs = supply()
    .filter((q) => q.genre === "film" && q.region === p.region && q.decade)
    .slice(0, 4);
  const first = turnOf(p, read(qs), { calls: [fetched(qs)] }).turn;
  const conversation = [
    { role: "agent", text: read(qs) },
    { role: "user", text: first },
  ];
  const again = turnOf(
    p,
    "Could you send the teams' real answers again please?",
    {
      conversation,
      calls: [fetched(qs)],
    },
  ).turn;
  assert.ok(again.startsWith("Here are the teams' answers again:\n"));
  assert.ok(first.includes(again.split("\n").slice(1).join("\n")));

  const night = [1, 2, 3].flatMap(() => conversation);
  assert.deepEqual(
    turnOf(p, "Final standings are in.", { conversation: night }),
    {
      end: true,
      reason: "the night is over",
    },
  );
});
