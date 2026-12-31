import { Button } from "@components/Button";
import { classes } from "@utils/misc";
import { findExportedComponentLazy } from "@webpack";
import { Clickable, showToast, useEffect, useLayoutEffect, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";

import type { Message } from "./chat";
import { discordText } from "./discordText";
import { refusedByHost } from "./draft";
import { countVotes, ownChoice, type Poll, PollClosed, pollResults, type TimeLeft, timeLeft, untilTimeChanges } from "./membershipPolls";
import { RateLimitedResponse } from "./rateLimit";
import { Emoji } from "./Reactions";

const Check = findExportedComponentLazy("CircleCheckIcon");

// Votes go to the community only. Discord's own card would send them to Discord.
export interface Polling {
    vote: (message: Message, answers: number[]) => Promise<void>;
    end: (message: Message) => Promise<void>;
    // Not while the member is timed out.
    allowed: boolean;
}

const votesLabel = (count: number) => discordText("XRkuof", count === 1 ? "1 vote" : `${count} votes`, { count });

function timeLabel(left: TimeLeft | undefined) {
    if (!left) return discordText("e+J3JZ", "Poll closed");
    if ("days" in left) return discordText("dex68a", `${left.days}d left`, left);
    if ("hours" in left) return discordText("BWqf0c", `${left.hours}h left`, left);
    return discordText("3SLXAz", left.minutes ? `${left.minutes}m left` : "< 1m left", left);
}

function voteProblem(error: unknown) {
    if (error instanceof PollClosed) return discordText("sad2PH", "Poll has closed");
    if (error instanceof RateLimitedResponse) return discordText("Whhv4w", "You are being rate limited.");
    if (refusedByHost(error)) return "You can’t vote in this poll right now.";
    return "Couldn’t confirm your vote. Check the poll and try again.";
}

// Discord's keys for its radio buttons: the arrows move the focus, and Space or Enter chooses.
function moveRadio(event: KeyboardEvent<HTMLElement>) {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const radios = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]'));
    const at = radios.findIndex(radio => radio === event.currentTarget.ownerDocument.activeElement);
    radios[(at + step + radios.length) % radios.length]?.focus();
}

export function PollCard({ id, message, poll, polling, limitTabs }: {
    // Names the question, which the message above is described by.
    id?: string; message: Message; poll: Poll; polling?: Polling; limitTabs?: () => void;
}) {
    const { endsAt, multiple } = poll;
    const [, tick] = useState(0);
    const left = poll.ended ? undefined : timeLeft(endsAt);
    const ended = !left;
    useEffect(() => {
        if (ended) return;
        const timer = setTimeout(() => tick(count => count + 1), untilTimeChanges(endsAt));
        return () => clearTimeout(timer);
    });

    const [chosen, setChosen] = useState<number[]>([]);
    const [peeking, setPeeking] = useState(false);
    const [busy, setBusy] = useState(false);
    const [news, setNews] = useState("");
    const own = ownChoice(poll);
    const voted = own.length > 0;
    const results = voted || ended || peeking;
    // A vote may also come from another device.
    useLayoutEffect(() => {
        if (!voted && !ended) return;
        setChosen([]);
        setPeeking(false);
    }, [voted, ended]);

    // The answers and the button change while someone uses them. Without this, focus
    // would drop to the page, and Discord would give the next key to its message box.
    const card = useRef<HTMLDivElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const held = useRef<Element | undefined>(undefined);
    const toAnswers = useRef(false);
    useLayoutEffect(() => {
        const root = card.current;
        if (!root || !held.current) return;
        const { activeElement, body } = root.ownerDocument;
        if (activeElement && activeElement !== body && !root.contains(activeElement)) return;
        const answer = toAnswers.current && !results && root.querySelector<HTMLElement>('[data-stop],[role="checkbox"]');
        if (answer) {
            toAnswers.current = false;
            answer.focus({ preventScroll: true });
        } else if (!held.current.isConnected) {
            (button.current ?? root.closest("li")?.querySelector<HTMLElement>('[role="article"]'))?.focus({ preventScroll: true });
        }
    });
    const stop = chosen[0] ?? poll.answers[0].id;
    useLayoutEffect(() => limitTabs?.(), [results, ended, stop]);

    const working = useRef(false);
    async function vote(answers: number[]) {
        if (working.current || !polling?.allowed) return;
        working.current = true;
        setBusy(true);
        setNews("");
        try {
            // Discord goes back to the answers after a vote is removed.
            toAnswers.current = !answers.length;
            await polling.vote(message, answers);
            setNews(answers.length ? discordText("o20GSo", "You have voted") : discordText("xcvy+3", "You have removed your vote"));
        } catch (error) {
            toAnswers.current = false;
            showToast({ text: voteProblem(error), variant: "critical" });
        } finally {
            working.current = false;
            setBusy(false);
        }
    }
    function choose(answer: number) {
        if (working.current || !polling?.allowed) return;
        setChosen(old => old.includes(answer) ? old.filter(other => other !== answer) : multiple ? [...old, answer] : [answer]);
    }
    function look(open: boolean) {
        setChosen([]);
        setPeeking(open);
        toAnswers.current = !open;
    }

    const label = discordText("sJpqBS", "Poll options");
    const rows = pollResults(poll, ended).map(({ id: answer, text, emoji, count, me, percent, winner }) => {
        const selected = !results && chosen.includes(answer);
        const content: ReactNode = <>
            {results && <span className="ic-poll-bar" style={{ width: percent + "%" }} aria-hidden />}
            {emoji && <Emoji emojiName={emoji} size="reaction" animated={false} className="ic-poll-emoji" />}
            <span className="ic-poll-text"><bdi>{text}</bdi></span>
            {me && <span className="ic-announcements">{discordText("8DAM+5", "You voted for this answer")}</span>}
            {winner && <span className="ic-announcements">Winning answer</span>}
            {results ? <span className="ic-poll-votes"><span>{votesLabel(count)}</span> <strong>{percent}%</strong></span>
                : <span className={classes("ic-poll-mark", multiple && "ic-poll-box")} aria-hidden />}
            {(me || winner) && <Check size="md" className="ic-poll-check" color="currentColor" secondaryColor="var(--white)" aria-hidden />}
        </>;
        const className = classes("ic-poll-answer", winner ? "ic-poll-winner" : me && !ended && "ic-poll-own");
        return results ? <li key={answer} className={className}>{content}</li>
            : <Clickable key={answer} className={className} role={multiple ? "checkbox" : "radio"} aria-checked={selected}
                aria-disabled={!polling?.allowed} onClick={() => choose(answer)}
                {...!multiple && { "data-stop": answer === stop || undefined, tabIndex: answer === stop ? 0 : -1 }}>{content}</Clickable>;
    });

    const ready = !!polling?.allowed && (voted || chosen.length > 0);
    return <div ref={card} className="ic-poll" onFocusCapture={e => { held.current = e.target; }}
        onBlurCapture={e => { if (e.relatedTarget) held.current = undefined; }}>
        <div id={id} className="ic-poll-question" dir="auto">{poll.question}</div>
        {!ended && <div className="ic-poll-note">{multiple ? discordText("yCXvxa", "Select one or more answers") : discordText("9Y2wKO", "Select one answer")}</div>}
        {results ? <ul aria-label={label} className="ic-poll-answers">{rows}</ul>
            : <div aria-label={label} className="ic-poll-answers" {...multiple ? { role: "group" }
                : { role: "radiogroup", "aria-orientation": "vertical" as const, onKeyDown: moveRadio }}>{rows}</div>}
        <div className="ic-poll-bottom">
            <span className="ic-poll-note">{votesLabel(countVotes(poll.answers))}<span aria-hidden> ∙ </span><span>{timeLabel(left)}</span></span>
            {!results && <Clickable className="ic-poll-look" onClick={() => look(true)}>{discordText("/KHAUF", "Show results")}</Clickable>}
            {/* One button for all steps, so that focus stays on it. For the same reason it is never disabled for the browser. */}
            {!ended && (peeking && !voted ? <Button key="action" ref={button} size="small" variant="secondary" onClick={() => look(false)}>{discordText("gNj6In", "Go back to vote")}</Button>
                : <Button key="action" ref={button} size="small" variant={voted ? "secondary" : "primary"} aria-disabled={busy || !ready} aria-busy={busy}
                    // The host may answer between two clicks. The second one, or a held Enter, must not take the vote back.
                    onKeyDown={(e: KeyboardEvent) => { if (e.repeat) e.preventDefault(); }}
                    onClick={(e: MouseEvent) => { if (ready && e.detail < 2) void vote(voted ? [] : chosen); }}>{voted ? discordText("XhQEh8", "Remove Vote") : discordText("JwkNU4", "Vote")}</Button>)}
        </div>
        <span className="ic-announcements" role="status">{news}</span>
    </div>;
}
