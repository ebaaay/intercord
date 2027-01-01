import { Button } from "@components/Button";
import type { RenderModalProps } from "@vencord/discord-types";
import { findComponentByCodeLazy, findExportedComponentLazy } from "@webpack";
import { Clickable, closeModal, Menu, Modal, openModal, Popout, React, TextArea, TextInput, useEffect, useLayoutEffect, useMemo, useRef, useState } from "@webpack/common";
import type { ComponentType, KeyboardEvent } from "react";

import { AutoModBlock } from "./autoModBlock";
import { discordText } from "./discordText";
import { refusedByHost } from "./draft";
import { Choice } from "./Invites";
import { DURATIONS, MAX_ANSWER, MAX_ANSWERS, MAX_QUESTION, type NewPoll, PollPosted, pollText } from "./membershipPolls";
import { type ActiveLimit, limitRules, type LimitRules, RateLimitedResponse } from "./rateLimit";
import { RateLimitNotice, useSecondsLeft } from "./RateLimitNotice";
import { Emoji, ReactionIcon, ReactionPicker } from "./Reactions";
import type { Room } from "./room";
import { whenPopupsClosed } from "./rowFocus";

const TrashIcon = findExportedComponentLazy("TrashIcon");
const Checkbox: ComponentType<{ checked: boolean; label: string; onChange: (checked: boolean) => void; }> = findComponentByCodeLazy('"data-mana-component":"checkbox"');

export interface PollMaker {
    allowed: boolean;
    create: (poll: NewPoll, nonce: string, again: boolean) => Promise<void>;
}
interface Rights { allowed: boolean; timedOut: boolean; rules: LimitRules; }
interface Answer { key: number; text: string; emoji?: string; }

let keys = 0;
const newAnswer = (): Answer => ({ key: keys++, text: "" });
const macOS = () => /Mac/.test(navigator.platform);
const shortcut = (e: KeyboardEvent) => (macOS() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey;

function durationLabel(hours: number) {
    if (hours === 72) return discordText("Xn5rX3", "3 days");
    if (hours === 168) return discordText("Lmq+rj", "1 week");
    if (hours === 336) return discordText("mb8A/O", "2 weeks");
    return discordText("b/mgtw", hours === 1 ? "1 hour" : `${hours} hours`, { num: hours });
}

function EmojiButton({ number, emoji, picking, pick, choose }: {
    number: string; emoji?: string; picking: boolean; pick: (open: boolean) => void; choose: (emoji?: string) => void;
}) {
    const button = useRef<HTMLDivElement>(null);
    const [menu, setMenu] = useState(false);
    const close = () => setMenu(false);
    return <>
        <Popout targetElementRef={button} position="bottom" align="left" animation={Popout.Animation.NONE} shouldShow={menu} onRequestClose={close}
            renderPopout={() => <Menu.Menu navId="intercord-poll-emoji" aria-label={discordText("cV+h7B", "Update emoji")} onClose={close}>
                <Menu.MenuGroup>
                    <Menu.MenuItem id="poll-media-replace" label={discordText("CZeRhU", "Replace Emoji")} action={() => pick(true)} />
                    <Menu.MenuItem id="poll-media-delete" label={discordText("IhMxgu", "Remove Emoji")} color="danger" action={() => choose()} />
                </Menu.MenuGroup>
            </Menu.Menu>}>
            {() => <Clickable innerRef={button} className="ic-poll-pick" aria-haspopup={emoji ? "menu" : "dialog"} aria-expanded={menu || picking}
                aria-label={emoji ? discordText("ncOAha", `Update emoji, ${emoji}, answer ${number}`, { emojiName: emoji, answerNumber: number })
                    : discordText("emdpNo", `Add emoji, answer ${number}`, { answerNumber: number })}
                onClick={() => emoji && !picking ? setMenu(open => !open) : pick(!picking)}>
                {emoji ? <Emoji emojiName={emoji} size="reaction" animated={false} className="ic-poll-emoji" /> : <ReactionIcon size="sm" color="currentColor" />}
            </Clickable>}
        </Popout>
        {picking && <ReactionPicker inDialog name={discordText("dzcU1Q", "Add emoji")} choose={choose} close={() => {
            pick(false);
            button.current?.focus();
        }} />}
    </>;
}

export function PollDialog({ modal, rights, create, closing }: {
    modal: RenderModalProps; rights: ReturnType<typeof createRights>; create: PollMaker["create"]; closing: { current: () => void; };
}) {
    // These can change while the dialog is open. What was typed stays in any case.
    const { allowed, timedOut, rules } = React.useSyncExternalStore(rights.subscribe, rights.read);
    const [question, setQuestion] = useState("");
    const [answers, setAnswers] = useState(() => [newAnswer(), newAnswer()]);
    const [multiple, setMultiple] = useState(false);
    const [hours, setHours] = useState(24);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [problem, setProblem] = useState<string>();
    const [limited, setLimited] = useState<ActiveLimit>();
    const [picking, setPicking] = useState<number>();
    const [busy, setBusy] = useState(false);
    const seconds = useSecondsLeft(limited, rules);
    // One for the whole dialog. After an unclear answer the host can tell whether it has this poll.
    const attempt = useRef({ nonce: crypto.randomUUID() as string, unclear: false, running: false }).current;
    const questionField = useRef<HTMLTextAreaElement>(null);
    const fields = useRef(new Map<number, HTMLInputElement | null>()).current;
    const bins = useRef(new Map<number, { current: HTMLElement | null; }>()).current;
    const addButton = useRef<HTMLButtonElement>(null);
    const confirmation = useRef<string | undefined>(undefined);
    useLayoutEffect(() => () => {
        if (confirmation.current) closeModal(confirmation.current);
    }, []);

    const count = useRef(answers.length);
    useEffect(() => {
        if (answers.length > count.current) fields.get(answers.at(-1)!.key)?.focus();
        count.current = answers.length;
    }, [answers.length]);

    function clear(name: string) {
        setErrors(({ [name]: _gone, ...rest }) => rest);
    }
    function change(key: number, next: Partial<Answer>) {
        clear(String(key));
        setAnswers(old => old.map(answer => answer.key === key ? { ...answer, ...next } : answer));
    }
    function add() {
        setAnswers(old => old.length < MAX_ANSWERS ? [...old, newAnswer()] : old);
    }
    function remove(index: number) {
        if (answers.length < 2) return;
        const next = answers[index === answers.length - 1 ? index - 1 : index + 1];
        if (answers.length === 2) addButton.current?.focus();
        else bins.get(next.key)?.current?.focus();
        setAnswers(answers.filter((_, i) => i !== index));
    }

    function check(): NewPoll | undefined {
        const found: Record<string, string> = {};
        const asked = pollText(question);
        const written = answers.map(answer => ({ ...answer, text: pollText(answer.text) }));
        if (!asked) found.question = discordText("gPX3oI", "Oops, you forgot something. Please add a question.");
        if (!written.some(({ text }) => text)) found[answers[0].key] = discordText("fYvzEX", "Oops, you forgot something. Please add at least one answer.");
        for (const { key, text, emoji } of written) if (emoji && !text) found[key] = discordText("8Qqkc+", "Don’t leave the answer field hanging! Please add some text.");
        setErrors(found);
        const bad = answers.find(({ key }) => found[key]);
        if (found.question) questionField.current?.focus();
        else if (bad) fields.get(bad.key)?.focus();
        else return { question: asked, multiple, hours, answers: written.filter(({ text }) => text).map(({ text, emoji }) => ({ text, ...emoji && { emoji } })) };
    }
    async function post() {
        if (attempt.running || !allowed || timedOut || seconds) return;
        const poll = check();
        if (!poll) return;
        attempt.running = true;
        setBusy(true);
        setProblem(undefined);
        setLimited(undefined);
        try {
            await create(poll, attempt.nonce, attempt.unclear);
            modal.onClose();
        } catch (error) {
            if (error instanceof AutoModBlock) setProblem(error.message);
            else if (error instanceof RateLimitedResponse) setLimited({ ...error.limited, rules });
            // An earlier attempt may have been posted without our knowing.
            else if (!attempt.unclear && refusedByHost(error)) setProblem("The community refused this poll. What you typed was kept.");
            else if (error instanceof PollPosted) {
                Object.assign(attempt, { nonce: crypto.randomUUID(), unclear: false });
                setProblem("This poll was already posted before you changed it. Post again only if you want another one.");
            } else {
                attempt.unclear = true;
                setProblem("Couldn’t confirm that the poll was posted. Try again, and it is posted only once.");
            }
        } finally {
            attempt.running = false;
            setBusy(false);
        }
    }

    closing.current = () => {
        if (attempt.running || confirmation.current) return;
        if (!question && !answers.some(({ text }) => text.trim())) return modal.onClose();
        confirmation.current = openModal(inner => <Modal {...inner} role="alertdialog" title={discordText("HMrgcp", "Are you sure?")}
            subtitle={discordText("Wxa/j8", "Are you sure you want to exit? Any changes made will be lost if you exit now.")}
            actions={[
                { text: discordText("2BR5R2", "Back to editing"), variant: "secondary", onClick: inner.onClose },
                { text: discordText("TzJA4g", "Exit"), variant: "critical-primary", onClick: () => {
                    inner.onClose();
                    modal.onClose();
                } }
            ]} />, { onCloseCallback() { confirmation.current = undefined; } });
    };

    function answerKey(e: KeyboardEvent<HTMLInputElement>, index: number) {
        const { key, text } = answers[index];
        if (e.nativeEvent.isComposing) return;
        if (e.key.toLowerCase() === "e" && shortcut(e)) {
            e.preventDefault();
            e.stopPropagation();
            setPicking(open => open === key ? undefined : key);
        } else if (e.key === "Enter" && !shortcut(e)) {
            e.preventDefault();
            if (e.repeat) return;
            if (index < answers.length - 1) fields.get(answers[index + 1].key)?.focus();
            else if (text.trim()) add();
        }
    }
    const denied = timedOut ? "You’re timed out, so you can’t post this poll now. What you typed is kept while this window is open."
        : !allowed ? "You can’t create polls in this channel anymore. What you typed is kept while this window is open." : undefined;
    const notice = denied ?? problem;
    return <Modal {...modal} onClose={() => closing.current()} title={discordText("GD/8X8", "Create a Poll")}
        notice={notice ? { message: notice, type: "critical", role: "alert" } : undefined}
        actionBarInput={<Checkbox checked={multiple} onChange={setMultiple} label={discordText("Ux+iQU", "Allow Multiple Answers")} />}
        // Discord's window would give the focus to this button and not to the question.
        actions={[{ text: discordText("JOj8Zk", "Post"), variant: "primary", onClick: post, loading: busy, disabled: !!denied || seconds > 0, ...{ autoFocus: false } }]}>
        <div className="ic-poll-form" onKeyDown={e => {
            if (e.key !== "Enter" || !shortcut(e) || e.repeat || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void post();
        }}>
            <RateLimitNotice limit={limited} seconds={seconds} />
            <TextArea label={discordText("WBiKnI", "Question")} placeholder={discordText("/uQqJW", "What question do you want to ask?")} value={question}
                onChange={text => {
                    clear("question");
                    setQuestion(text.replace(/[\r\n]+/g, " "));
                }} inputRef={questionField} maxLength={MAX_QUESTION} error={errors.question} rows={1} autosize autoFocus dir="auto" {...{ showCharacterCount: true }} />
            <div role="group" aria-label={discordText("oMBfeS", "Answers")} className="ic-poll-fields">
                <span className="ic-poll-label" aria-hidden>{discordText("oMBfeS", "Answers")}</span>
                {answers.map(({ key, text, emoji }, index) => {
                    const number = String(index + 1), bin = bins.get(key) ?? { current: null };
                    bins.set(key, bin);
                    return <TextInput key={key} value={text} onChange={next => change(key, { text: next })} maxLength={MAX_ANSWER} dir="auto"
                        inputRef={node => { fields.set(key, node); }} error={errors[key]} placeholder={discordText("NNHVlv", "Type your answer")}
                        aria-label={discordText("3+V8G9", `Answer ${number}`, { answerNumber: number })} onKeyDown={e => answerKey(e, index)}
                        {...{
                            leading: { type: "emoji", button: <EmojiButton number={number} emoji={emoji} picking={picking === key}
                                pick={open => setPicking(open ? key : undefined)} choose={next => change(key, { emoji: next })} /> },
                            trailing: answers.length > 1 ? {
                                "aria-label": discordText("22fjEc", `Remove answer ${number}`, { answerNumber: number }), icon: TrashIcon, onClick: () => remove(index), buttonRef: bin
                            } : undefined
                        }} />;
                })}
                {answers.length < MAX_ANSWERS && <Button ref={addButton} size="small" variant="secondary" className="ic-poll-add" onClick={add}>
                    {discordText("B2Uvme", "Add another answer")}
                </Button>}
            </div>
            <Choice label={discordText("bGHzxb", "Duration")} options={DURATIONS.map(value => ({ value, label: durationLabel(value) }))} value={hours} change={setHours} disabled={busy} />
        </div>
    </Modal>;
}

// A modal is drawn apart from the channel, so it asks here what is allowed now.
function createRights(rights: Rights) {
    const listeners = new Set<() => void>();
    return {
        read: () => rights,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        update(next: Rights) {
            if (next.allowed === rights.allowed && next.timedOut === rights.timedOut && next.rules.revision === rights.rules.revision && next.rules.owner === rights.rules.owner) return;
            rights = next;
            listeners.forEach(listener => listener());
        }
    };
}

export function usePollDialog(room: Room, polls: PollMaker | undefined, sent: () => void, focus: () => void) {
    const current: Rights = { allowed: polls?.allowed === true, timedOut: room.server.timedOutUntil !== undefined, rules: limitRules(room) };
    const rights = useMemo(() => createRights(current), []);
    useLayoutEffect(() => rights.update(current));
    const latest = useRef({ polls, sent, focus });
    latest.current = { polls, sent, focus };
    const dialog = useRef<string | undefined>(undefined);
    // It belongs to this channel.
    useLayoutEffect(() => () => {
        if (dialog.current) closeModal(dialog.current);
    }, []);
    return () => {
        if (dialog.current) return;
        const closing = { current: () => {} };
        dialog.current = openModal(modal => <PollDialog modal={modal} rights={rights} closing={closing} create={async (...args) => {
            const { polls } = latest.current;
            if (!polls) throw new Error("Unsupported member polls");
            await polls.create(...args);
            latest.current.sent();
        }} />, {
            onCloseRequest: () => closing.current(),
            onCloseCallback() {
                dialog.current = undefined;
                whenPopupsClosed(document, () => latest.current.focus());
            }
        });
    };
}
