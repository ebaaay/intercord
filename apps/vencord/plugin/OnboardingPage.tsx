// "Onboarding" in the server settings: the channels that everybody starts with
// and the questions for new members. The host decides who may change them.
import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { Modal, openModal, useEffect, useRef, useState } from "@webpack/common";

import { ChannelPicker } from "./ChannelPicker";
import { discordText } from "./discordText";
import { JoiningQuestions } from "./JoiningQuestions";
import { MAX_QUESTIONS, MIN_CHANNELS, MIN_WRITABLE, type Onboarding, type OnboardingResult } from "./onboarding";
import { changed, draftOf, mergeDraft, moved, newQuestion, previewOf, questionProblem, requirements, saveProblem, type SetupDraft, setupOf, stored } from "./onboardingDraft";
import { QuestionEditor } from "./QuestionEditor";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

const title = () => discordText("LdxCK/", "Onboarding");

export function saveText(result: OnboardingResult) {
    switch (result.state) {
        case "below": return `Nothing was saved, because too few default channels are left. Onboarding needs ${MIN_CHANNELS} that everyone can see, and everyone must be able to write in ${MIN_WRITABLE} of them. Check the permissions of @everyone, or switch onboarding off.`;
        case "invalid": return "The community couldn’t save this. Every channel has to be visible to @everyone and to you, and an emoji may be gone. Check them and save again.";
        case "denied": return "You need the permissions Manage Server and Manage Roles to change this. Nothing was saved.";
        case "gone": return "This community no longer offers onboarding. Nothing was saved.";
        case "limited": return `You are saving too often. Try again in ${result.seconds} seconds.`;
        case "unauthorized": return "Your session has ended, so nothing was saved.";
        default: return "Couldn’t confirm whether your changes were saved. Save again to make sure. Nothing is saved twice.";
    }
}

export function OnboardingPage({ source, server, guard }: SettingsPageProps) {
    const state = source.onboarding(), emoji = source.expressions()?.view();
    const [base, setBase] = useState<Onboarding>();
    const [draft, setDraft] = useState<SetupDraft>();
    const [open, setOpen] = useState<string>();
    const [saving, setSaving] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    // What takes the focus once a question closes or goes, because its button is
    // gone: the key of another question, or "" for the button that adds one.
    const [next, focusNext] = useState<string>();
    const target = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        if (next === undefined) return;
        target.current?.focus();
        focusNext(undefined);
    }, [next]);
    const closed = useRef(false);
    const busy = useRef(false);
    const now = useRef({ base, draft });
    now.current = { base, draft };

    function show(next: Onboarding) {
        setBase(next);
        setDraft(draftOf(next));
    }
    // Somebody else saved. What this editor changed stays.
    function takeOver(next: Onboarding) {
        const { base, draft } = now.current;
        if (!base || !draft || !changed(draft, draftOf(base))) return show(next);
        const merged = mergeDraft(draft, draftOf(base), draftOf(next));
        setBase(next);
        setDraft(merged.draft);
        tell(merged.text + (!merged.left ? " Nothing of yours is left to save."
            : merged.both ? " You changed the questions too. If you save, your version replaces theirs. Reset shows theirs."
                : " Your changes were not saved and are still here. Check them and save again."), true);
    }
    function update() {
        const next = state?.view().onboarding, { base, draft } = now.current;
        if (!next || next.below === undefined || busy.current) return;
        if (!base || next.revision !== base.revision) return takeOver(next);
        // The same questions with other channels, because one was hidden or is back. Nobody saved anything.
        if (!draft || JSON.stringify(next) === JSON.stringify(base)) return;
        setBase(next);
        setDraft(mergeDraft(draft, draftOf(base), draftOf(next)).draft);
    }
    useEffect(() => {
        closed.current = false;
        if (!state) return;
        const stop = state.subscribe(update);
        update();
        void state.refresh().then(read => { if (!read && !closed.current && !now.current.base) tell("Couldn’t load onboarding.", true); });
        return () => {
            closed.current = true;
            stop();
        };
    }, [state]);

    async function save() {
        if (!state || !base || !draft || busy.current) return;
        const sent = setupOf(draft);
        busy.current = true;
        setSaving(true);
        const result = await state.save(sent, base.revision);
        busy.current = false;
        if (closed.current) return;
        setSaving(false);
        const latest = state.view().onboarding;
        if (result.state === "saved") show(latest && latest.revision >= result.onboarding.revision ? latest : result.onboarding);
        // Its answer was lost, or it was sent again after that.
        else if ((result.state === "unclear" || result.state === "conflict") && latest && latest.revision > base.revision) {
            if (!stored(sent, latest)) return takeOver(latest);
            show(latest);
        } else return tell(saveText(result), true);
        setOpen(undefined);
        tell("Saved.");
    }

    if (!draft || !base) return <SettingsForm guard={guard} status={status} dirty={false} saving={false} onSave={() => {}} onReset={() => {}}>
        <h2>{title()}</h2>
        <Button type="button" variant="secondary" disabled={guard.ended} onClick={() => void state?.refresh()}>Reload onboarding</Button>
    </SettingsForm>;

    const dirty = changed(draft, draftOf(base)), disabled = saving || guard.ended || !!guard.revoked;
    const edit = (change: Partial<SetupDraft>) => setDraft(before => before && { ...before, ...change });
    const { chosen, writable, missing, missingWritable, met } = requirements(draft.defaults, server.channels);
    const problem = saveProblem(draft, server.channels), asked = draft.questions.find(({ key }) => key === open);
    const preview = previewOf(draft), joining = draft.questions.some(question => question.joining && question.answers.length);
    const form = { guard, status, dirty, saving, blocked: !!problem, onSave: () => void save(), onReset() {
        show(base);
        setOpen(undefined);
        tell("Your changes were undone.");
    } };
    if (asked) return <SettingsForm {...form}>
        <QuestionEditor key={asked.key} question={asked} server={server} emoji={emoji} disabled={disabled} note={note} close={() => {
            setOpen(undefined);
            focusNext(asked.key);
        }}
            change={question => edit({ questions: draft.questions.map(one => one.key === question.key ? question : one) })} />
    </SettingsForm>;
    return <SettingsForm {...form}>
        <h2>{title()}</h2>
        <FormSwitch hideBorder title={discordText("Yz7hsB", "Enable Onboarding")} value={draft.enabled} disabled={disabled || !draft.enabled && !met} onChange={enabled => edit({ enabled })}
            description={base.enabled ? base.below ? "Onboarding is switched on but not in use, because too few default channels are left. Nobody is asked, and everybody sees every channel."
                : discordText("MBdTCZ", "Onboarding is Enabled") : discordText("Wslim+", "Onboarding is Disabled")} />
        <section className="ic-settings-field">
            <strong>{discordText("u/ji07", "To enable Onboarding, you must meet these requirements.")}</strong>
            <ul className="ic-requirements">
                <li data-met={!missing}>{MIN_CHANNELS} default channels that everyone can see: {chosen} chosen{missing > 0 && `, ${missing} missing`}</li>
                <li data-met={!missingWritable}>{MIN_WRITABLE} of them where everyone can write: {writable} text channels or forums{missingWritable > 0 && `, ${missingWritable} missing`}</li>
            </ul>
            <div className="ic-settings-help"><span>The community checks the permissions of @everyone when you save. Announcement and voice channels don’t count as ones to write in.</span></div>
        </section>
        <section className="ic-settings-field">
            <h3>{discordText("4GSygh", "Default Channels")}</h3>
            <p>{discordText("Kq7FAS", "Set default channels every member will see in their channel list when they join. Members can add more channels using Customization Questions.")}</p>
            <ChannelPicker label={discordText("4GSygh", "Default Channels")} server={server} value={draft.defaults} disabled={disabled} note={note} onChange={defaults => edit({ defaults })} />
        </section>
        <section className="ic-settings-field">
            <h3>{discordText("dqCzoT", "Questions")} ({draft.questions.length} of {MAX_QUESTIONS})</h3>
            <p>An answer adds channels to a member’s list. It never gives a role or a permission.</p>
            <ol className="ic-channel-list" aria-label={discordText("dqCzoT", "Questions")}>
                {draft.questions.map((question, at) => {
                    const name = question.title.trim() || `question ${at + 1}`;
                    const details = [question.joining ? "Asked when joining" : "Under Channels & Roles", question.required && "required", questionProblem(question) && "not complete"].filter(Boolean).join(", ");
                    return <li key={question.key} className="ic-channel-row">
                        <button type="button" ref={next === question.key ? target : undefined} aria-label={`Edit ${name} ${details}`} onClick={() => setOpen(question.key)}><bdi>{name}</bdi><span> {details}</span></button>
                        {[-1, 1].map(step => <button key={step} type="button" aria-label={`Move ${name} ${step < 0 ? "up" : "down"}`} aria-disabled={disabled || !draft.questions[at + step]} onClick={() => {
                            if (disabled || !draft.questions[at + step]) return;
                            edit({ questions: moved(draft.questions, at, step) });
                            note(`${name} moved to place ${at + step + 1}.`);
                        }}>{step < 0 ? "↑" : "↓"}</button>)}
                        <button type="button" aria-label={`Delete ${name}`} aria-disabled={disabled} onClick={() => {
                            if (disabled) return;
                            edit({ questions: draft.questions.filter(({ key }) => key !== question.key) });
                            note(`Deleted ${name}. Save to keep this change.`);
                            focusNext((draft.questions[at + 1] ?? draft.questions[at - 1])?.key ?? "");
                        }}>✕</button>
                    </li>;
                })}
            </ol>
            <div className="ic-channel-buttons">
                <Button type="button" ref={next === "" ? target : undefined} disabled={disabled || draft.questions.length >= MAX_QUESTIONS} onClick={() => {
                    const question = newQuestion();
                    edit({ questions: [...draft.questions, question] });
                    setOpen(question.key);
                }}>{discordText("//Ya3O", "Add a Question")}</Button>
                <Button type="button" variant="secondary" disabled={!joining} onClick={() => openModal(modal => <Modal {...modal} size="lg" title={discordText("hymc8s", "Preview")}>
                    <JoiningQuestions name={server.name} setup={preview} channels={server.channels} emoji={emoji} leave={modal.onClose} leaveLabel={discordText("cpT0Cq", "Close")}
                        finish={async () => { modal.onClose(); return undefined; }} />
                </Modal>)}>{discordText("hymc8s", "Preview")}</Button>
            </div>
        </section>
        {dirty && problem && <p className="ic-settings-problem">{problem}</p>}
    </SettingsForm>;
}
