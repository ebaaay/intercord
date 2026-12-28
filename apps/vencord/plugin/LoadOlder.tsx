import { Button } from "@components/Button";

export type OlderState = "idle" | "loading" | "failed" | "restarted" | "end";

// The button above a list that opens on its newest rows, and what happened to it.
// It stays focusable while it has nothing to do, so a keyboard user keeps their place.
export function LoadOlder({ state, rows, list, load }: {
    state: OlderState; rows: "messages" | "replies"; list: "channel" | "thread"; load: () => void;
}) {
    const idle = state !== "loading" && state !== "end";
    return <>
        <Button size="small" variant="secondary" aria-disabled={!idle} onClick={() => { if (idle) load(); }}>
            {state === "failed" ? `Retry loading older ${rows}` : `Load older ${rows}`}
        </Button>
        <span role="status">{{
            idle: "", loading: "Loading…", end: `Beginning of ${list}`, failed: `Couldn’t load older ${rows}.`,
            restarted: `This list started again from the newest ${rows}.`
        }[state]}</span>
    </>;
}
