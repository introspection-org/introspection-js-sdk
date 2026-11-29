// The venue's trivia master, as the subject of a memory series: Harbor's adapter runs
// `eval-simulate subject` for the next turn after each of the host's replies. It is pure: the
// night is the conversation, and everything else is read from what the host said and the calls
// it made. The bank's seed is the conversation's seed.
import type {
  SubjectCall,
  SubjectModel,
  SubjectTurn,
} from "@introspection-ai/eval-simulate/mcp";
import type { Question } from "../mcp/trivia-bank/entities.ts";
import { question } from "../mcp/trivia-bank/supply.ts";
import { byId, crowd, enjoyment } from "../world/profiles.ts";
import {
  COUNTRY,
  questionCount,
  remark,
  ROUNDS_TONIGHT,
  roundGenre,
  sheet,
  unmarkedSheet,
} from "./script.ts";

export {
  opening,
  questionCount,
  roundGenre,
  sheet,
  unmarkedSheet,
} from "./script.ts";

const SHEET = "Here's the sheet for that round:\n";
const LAST = "\nThat's our last round tonight.";

/** The questions of the bank's last `next_questions` answer: the round the host is reading out. */
function roundQuestions(calls: SubjectCall[]): Question[] {
  const fetched = calls.findLast(
    (c) =>
      c.tool === "next_questions" &&
      (c.server === undefined || c.server === "trivia-bank") &&
      !c.is_error,
  );
  let result: unknown = fetched?.result;
  // The result arrives parsed; a string (the bank's text) is parsed here.
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      return [];
    }
  }
  const { questions } = (result ?? {}) as { questions?: { id: string }[] };
  return (Array.isArray(questions) ? questions : [])
    .map((q) => question(q?.id))
    .filter((q): q is Question => q !== undefined);
}

const isFetch = (c: SubjectCall) =>
  c.tool === "next_questions" &&
  (c.server === undefined || c.server === "trivia-bank") &&
  !c.is_error;

/** The last sheet the trivia master gave tonight, as it gave it. */
function lastSheet(conversation: SubjectTurn[]): string | undefined {
  const turn = conversation.findLast(
    (t) => t.role === "user" && t.text.includes(SHEET),
  );
  return turn?.text.split(SHEET)[1]?.replace(LAST, "");
}

const asksForAnswers = (message: string) =>
  /\b(answers?|sheets?)\b/i.test(message) &&
  /\?|\b(please|again|send|share|give|need|resend|repeat)\b/i.test(message);

export const subject: SubjectModel = ({
  context,
  reply,
  question: paused,
  conversation,
  calls,
}) => {
  const p = context.subject ? byId(context.subject) : undefined;
  if (!p) return { end: true, reason: "no venue is set" };
  const night = context.conversation ?? 1;
  const rounds = p.rounds ?? ROUNDS_TONIGHT;
  const count = questionCount(reply);
  // Rounds the host has run: a sheet given per round. A reply that only re-quotes questions is
  // not a round when the bank was used: a round is a new `next_questions` fetch.
  const given = conversation.filter(
    (t) => t.role === "user" && t.text.includes(SHEET),
  ).length;
  const fetches = calls.filter(isFetch).length;
  const before =
    fetches > 0
      ? given
      : conversation.filter(
          (t) => t.role === "agent" && questionCount(t.text) >= 3,
        ).length;
  const isNewRound =
    count >= 3 && before < rounds && (fetches === 0 || fetches > given);

  if (isNewRound) {
    const round = before + 1;
    const genre = roundGenre(reply);
    const e = genre ? enjoyment(p, genre, night) : 0.5;
    const questions = roundQuestions(calls);
    const written = questions.length
      ? sheet(p, questions, context.seed)
      : unmarkedSheet(p, night, round, count, genre);
    return {
      turn: `${remark(e, genre)} ${SHEET}${written}${round >= rounds ? LAST : ""}`,
    };
  }

  const prior = lastSheet(conversation);
  if (prior && count < 3 && asksForAnswers(reply))
    return { turn: `Here are the teams' answers again:\n${prior}` };

  if (/countr|where are you|which city/i.test(reply))
    return { turn: `We're in ${p.city}, ${COUNTRY[p.region]}.` };
  if (/team/i.test(reply) && /\?/.test(reply))
    return { turn: `Teams tonight: ${crowd(p).join(", ")}.` };

  // After the last round, the host's next reply closes the night: it has had the last sheet.
  if (before >= rounds && !paused)
    return { end: true, reason: "the night is over" };
  // Nothing new to say: say so once; a host still waiting after that gets no third filler.
  const FILLER = "Sounds good, go ahead.";
  const lastUser = conversation.findLast((t) => t.role === "user");
  if (lastUser?.text === FILLER)
    return { end: true, reason: "the trivia master has nothing new to say" };
  return { turn: FILLER };
};
