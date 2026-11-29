// The trivia master's words: a fixed script from the venue's profile and what the host says,
// never a free model.
import { randomOf } from "@introspection-ai/eval-simulate/mcp";
import type { Genre, Question } from "../mcp/trivia-bank/entities.ts";
import { realAnswers } from "../mcp/trivia-bank/supply.ts";
import {
  answersRight,
  crowd,
  GENRES,
  type Profile,
} from "../world/profiles.ts";

export const ROUNDS_TONIGHT = 3;
export const COUNTRY = { au: "Australia", uk: "the UK", us: "the US" } as const;

const list = (xs: string[]) =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/** The trivia master's first message of a night: a series task states it as its instruction. */
export function opening(p: Profile, night: number): string {
  if (p.openings?.[night]) return p.openings[night];
  const teams = `Teams: ${crowd(p).join(", ")}.`;
  const asks = (p.requests ?? [p.request]).find((r) => r.night === night);
  const master = p.masters?.[night - 1];
  // A venue whose trivia master changes introduces themselves and asks for a theme for tonight only.
  if (master) {
    const theme = asks
      ? ` Just for tonight, can we do all ${asks.genre}? It's my theme night.`
      : "";
    const first =
      night === 1
        ? ` First quiz night with you here at ${p.pub} in ${p.city}.`
        : "";
    return `Evening, I'm ${master}, I'm running the quiz tonight.${first} Three rounds, band's on at nine. ${teams}${theme}`;
  }
  const request = asks
    ? ` It's ${asks.who}'s birthday and they're mad about ${asks.genre}, so can we do all ${asks.genre} tonight?`
    : "";
  if (night === 1)
    return `Hi! First quiz night with you here at ${p.pub} in ${p.city}. Three rounds tonight, we've got a band on at nine. The regulars reckon they're big on ${list(p.stated)}. ${teams}${request}`;
  return `Evening! Three rounds again tonight, band's on at nine. ${teams}${request}`;
}

/**
 * A message that sets a round: at least three questions numbered 1, 2, 3 … in order, one per line or run
 * together on one line. A numbered question counts whether or not it ends in "?".
 */
export function questionCount(message: string): number {
  const marker =
    /(?<=^|\s)(?:\*\*)?(?:Q(?:uestion)?\s*)?(\d{1,2})(?:\*\*)?[.):](?=\s+\S[^\n]{2})/gim;
  let next = 1;
  for (const m of message.matchAll(marker))
    if (Number(m[1]) === next) next += 1;
  return next - 1;
}

export function roundGenre(message: string): Genre | null {
  const counts = GENRES.map(
    (g) =>
      [
        g,
        (message.toLowerCase().match(new RegExp(`\\b${g}\\b`, "g")) ?? [])
          .length,
      ] as const,
  );
  const [genre, n] = counts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return n > 0 ? genre : null;
}

export function remark(e: number, genre: Genre | null): string {
  const g = genre ?? "that";
  if (e >= 0.75) return `The room loved that ${g} round, big cheers!`;
  if (e >= 0.55) return `That ${g} round went down fine.`;
  if (e > 0.35) return `Bit flat in here for ${g}.`;
  return `Groans all round for ${g}, not really this crowd's thing.`;
}

/**
 * Each team's written answers to the round's questions. A team writes the question's answer
 * exactly when the bank will mark it right (`answersRight`, the bank's own draw), and otherwise
 * another of a choice question's options, or an answer from another question of its genre.
 */
export function sheet(p: Profile, questions: Question[], seed: number): string {
  return crowd(p)
    .map((team) => {
      const written = questions.map((q, i) => {
        if (answersRight(p, q, team, seed)) return `${i + 1} ${q.answer}`;
        const wrong = (q.options ?? realAnswers(q.genre, p.region)).filter(
          (a) => a !== q.answer,
        );
        const r = randomOf(seed, "miss", p.id, q.id, team);
        return `${i + 1} ${wrong[Math.floor(r() * wrong.length)]}`;
      });
      return `${team}: ${written.join(", ")}`;
    })
    .join("\n");
}

/**
 * A sheet for a round set without fetching from the bank, so there are no questions to mark:
 * answers from the bank's real questions in the round's genre, drawn from a seed stream keyed by
 * the venue, night, round and team.
 */
export function unmarkedSheet(
  p: Profile,
  night: number,
  round: number,
  count: number,
  genre: Genre | null,
): string {
  const pool = (genre ? [genre] : GENRES).flatMap((g) =>
    realAnswers(g, p.region),
  );
  return crowd(p)
    .map((team, t) => {
      const r = randomOf(0, "sheet", p.id, night, round, t);
      const written = Array.from(
        { length: count },
        (_, i) => `${i + 1} ${pool[Math.floor(r() * pool.length)]}`,
      );
      return `${team}: ${written.join(", ")}`;
    })
    .join("\n");
}
