import assert from "node:assert/strict";
import { test } from "node:test";
import { call, connect } from "@introspection-ai/eval-simulate/mcp/testing";
import { startServices } from "@introspection-ai/eval-simulate/mcp";
import { questionCount, sheet } from "../mcp/subject/handlers.ts";
import { ALL, crowd } from "../world/profiles.ts";
import { checkRecipeFakes } from "@introspection-ai/eval-simulate/mcp/checks";
import { fakes } from "../mcp/index.ts";
import { fakes as seriesFakes } from "../mcp/series.ts";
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
});

test("the sheet reads as real written answers, and is given again on request", async () => {
  const p = ALL[0];
  assert.doesNotMatch(sheet(p, 1, 1, 8), /sheet-/);
  assert.equal(sheet(p, 1, 1, 8), sheet(p, 1, 1, 8));
  // A film round's sheet holds answers from the bank's own film questions.
  const film = new Set(realAnswers("film", p.region));
  for (const line of sheet(p, 1, 1, 4, "film").split("\n"))
    for (const written of line.split(": ")[1].split(/, (?=\d+ )/))
      assert.ok(film.has(written.replace(/^\d+ /, "")), written);
  const services = await startServices(seriesFakes, {
    world,
    scenario: p.id,
    clock: new Date("2026-11-20T09:00:00Z"),
    seed: 1,
  });
  try {
    const subject = await connect(services, "subject");
    await call(subject, "say", { text: "" });
    const round = [1, 2, 3, 4]
      .map((n) => `${n}. Question ${n} about film.`)
      .join("\n");
    const first = await call(subject, "say", { text: round });
    assert.ok(first.includes(crowd(p)[0]));
    for (let i = 0; i < 3; i++) {
      const again = await call(subject, "say", {
        text: "Could you send the teams' real answers again please?",
      });
      assert.ok(again.includes(first.split("\n").slice(1, 3).join("\n")));
    }
  } finally {
    await services.close();
  }
});
