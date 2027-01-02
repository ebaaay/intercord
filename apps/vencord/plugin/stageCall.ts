// What the page and the main process say to each other about a stage. Uses nothing
// of Discord or of Node, so the voice harness runs the same code.

/** `back` sends somebody to the audience, and also dismisses a hand or withdraws an invitation. */
export type StageStep = { do: "raise" | "lower" | "speak" | "decline"; } | { do: "invite" | "back"; member: string; discordId?: string; };

/** `closing` is done as well, but the host's voice service has not confirmed yet that the member is not heard any more. */
export type StageResult = { state: "done" | "closing" | "denied" | "gone" | "full" | "limited" | "invalid" | "unauthorized" | "unclear"; };

/** The raised hands in their order, and who is invited to speak. */
export interface StageState { hands: readonly string[]; invited: readonly string[]; }
