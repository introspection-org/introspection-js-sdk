export type Conversation = {
  night: number; // this venue's nights so far with the host
  phase: "closed" | "open" | "last-round-in" | "ended";
  roundsTonight: number;
  lastSheet?: string; // the last round's sheet, given again on request
};
export type SubjectState = {
  seed: number;
  venue: string | null; // the profile id (world/profiles.ts)
  conversation: Conversation;
};
