import type { State } from "../mcp/trivia-bank/entities.ts";
import {
  ALL,
  CASES,
  SERIES,
  CROWD_SIZES,
  HELDOUT,
  PAGE,
} from "../world/profiles.ts";
import { SERIES_NIGHTS } from "../mcp/trivia-bank/supply.ts";
import { base } from "./base.ts";
import returning from "./returning.ts";
import secondWeek from "./second-week.ts";

export type World = { "trivia-bank": State };

// One scenario per venue a memory search plays: it sets the venue's profile, nothing else.
const venues = Object.fromEntries(
  [...ALL, ...SERIES].map((p) => [
    p.id,
    (w: World) => {
      w["trivia-bank"].venue = p.id;
    },
  ]),
);

// The same venues for the platform evals: the crowd answers each question as it's served.
const crowds = Object.fromEntries(
  [...ALL, ...PAGE, ...HELDOUT].map((p) => [
    `crowd-${p.id}`,
    (w: World) => {
      w["trivia-bank"].venue = p.id;
      w["trivia-bank"].crowd = true;
    },
  ]),
);

// The approved cases' worlds: the bank's history from a scenario, and the case's venue. A case's
// night is its conversation (EVAL_SIMULATE_CONVERSATION): c1 plays night 4, c2 night 2, c3 night 1.
const at = (venue: string, history?: (w: World) => void) => (w: World) => {
  history?.(w);
  w["trivia-bank"].venue = venue;
};
const cases = {
  "case-c1": at("case-c1", returning),
  "case-c2": at("case-c2", secondWeek),
  "case-c3": at("case-c3"),
};
void CASES;

export const SCENARIOS: Record<string, (world: World) => void> = {
  returning,
  "second-week": secondWeek,
  ...venues,
  ...crowds,
  ...cases,
};

/** The nights a memory series plays at a venue, each its own conversation (the owner's three). */
export const SERIES_CONVERSATIONS = 3;

/**
 * A memory series' conversation builds its world from its context alone: the subject is the venue, and the
 * conversation is the night, which gets its own share of the venue's questions, so two nights never share one
 * (each conversation starts from fresh fakes). An explicit scenario still wins, as it does for the other runners.
 */
export function world(
  scenario: string | undefined,
  _clock: Date,
  seed = 0,
  context?: { subject?: string; conversation?: number },
): World {
  const w = base(seed);
  const series = scenario === undefined && context?.subject !== undefined;
  if (series) scenario = context?.subject;
  if (scenario === undefined) return w;
  const change = SCENARIOS[scenario];
  if (!change) throw new Error(`Unknown scenario: ${scenario}`);
  change(w);
  const nights = seriesNights(process.env.EVAL_SIMULATE_SERIES_NIGHTS);
  if (nights !== undefined) w["trivia-bank"].series_nights = nights;
  const night = seriesNight(process.env.EVAL_SIMULATE_NIGHT, nights);
  if (night !== undefined) w["trivia-bank"].series_night = night;
  if (series && context?.conversation !== undefined) {
    const n = context.conversation;
    if (!Number.isInteger(n) || n < 1 || n > SERIES_CONVERSATIONS)
      throw new Error(
        `A series' conversation is a night from 1 to ${SERIES_CONVERSATIONS}: ${n}`,
      );
    w["trivia-bank"].series_nights = SERIES_CONVERSATIONS;
    w["trivia-bank"].series_night = n;
  }
  const teams = crowdSize(process.env.EVAL_SIMULATE_TEAMS);
  if (teams !== undefined) w["trivia-bank"].crowd_size = teams;
  return w;
}

/** `EVAL_SIMULATE_TEAMS`, how many of the venue's teams a crowd plays (one of CROWD_SIZES); unset or empty is the default. */
export function crowdSize(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const teams = Number(value);
  if (!(CROWD_SIZES as readonly number[]).includes(teams))
    throw new Error(
      `EVAL_SIMULATE_TEAMS must be one of ${CROWD_SIZES.join(", ")}: ${value}`,
    );
  return teams;
}

/** `EVAL_SIMULATE_SERIES_NIGHTS`, the nights a series splits a venue's questions across; unset or empty is SERIES_NIGHTS. */
export function seriesNights(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const nights = Number(value);
  if (!Number.isInteger(nights) || nights < 1 || nights > SERIES_NIGHTS)
    throw new Error(
      `EVAL_SIMULATE_SERIES_NIGHTS must be from 1 to ${SERIES_NIGHTS}: ${value}`,
    );
  return nights;
}

/** `EVAL_SIMULATE_NIGHT`, the night of the series a sandbox plays (1 to its nights); unset or empty is none. */
export function seriesNight(
  value: string | undefined,
  nights = SERIES_NIGHTS,
): number | undefined {
  if (!value) return undefined;
  const night = Number(value);
  if (!Number.isInteger(night) || night < 1 || night > nights)
    throw new Error(
      `EVAL_SIMULATE_NIGHT must be a night from 1 to ${nights}: ${value}`,
    );
  return night;
}
