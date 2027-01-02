import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { useEffect, useRef, useState } from "@webpack/common";

import { failures, limited, type StepProps, unknown, useAction, useOpen } from "./channelActions";
import {
    allows, applyRules, bitsFor, type ChannelPermissions, inherits, MAX_RULE_CHANGES, mergeRules, type Rule, ruleChanges, type RuleChange, ruleKey,
    rulesAfterLost, type RuleTarget, type Setting, settingOf, withBits, withSetting
} from "./channelRules";
import { channelPermissions, hasPermission } from "./roleCatalog";
import { SettingsForm, useSettingsStatus } from "./SettingsParts";

const everyone: RuleTarget = { type: "role", id: "everyone" };
const settings: [Setting, string][] = [["deny", "Deny"], ["inherit", "Default"], ["allow", "Allow"]];
const VIEW = 10n, SEND = 11n;
// Threads of text and announcement channels. Forums do not look at these.
const threads = [34n, 35n, 36n, 38n];
const stageOnly = [32n, 22n], voiceOnly = [20n, 21n, 9n, 33n, 44n, ...stageOnly], textOnly = [SEND, 14n, 15n, 16n, 17n, 49n, 52n, 13n, 6n, 51n, 29n, ...threads];
const notYours = "You can’t do this. Either it changes a permission that you don’t have here yourself, or you can no longer change permissions. Nothing was saved.";
const unreachable = "Couldn’t reach the community. Your changes are still here.";
const gone = "This is gone, or you can no longer change its permissions.";

// What this kind of channel can use. A category passes everything on.
export function permissionsFor(type: string) {
    const other = type === "category" ? [] : type === "voice" ? [...textOnly, ...stageOnly] : type === "stage" ? [...textOnly, 21n, 9n, 33n, 44n] : type === "forum" ? [...voiceOnly, 13n, 14n, 15n, 17n, 49n, 6n, 51n, 29n, ...threads] : type === "announcement" ? [...voiceOnly, 36n] : voiceOnly;
    return channelPermissions.filter(({ bit }) => !other.includes(bit));
}

export function ChannelPermissionsPage({ session, server, guard, onSaved, id, said: first, back }: StepProps & { id: string; said?: string; }) {
    const [base, setBase] = useState<ChannelPermissions>();
    const [draft, setDraft] = useState<Rule[]>([]);
    const [added, setAdded] = useState<RuleTarget[]>([]);
    const [selected, select] = useState(everyone);
    const [syncing, setSyncing] = useState(false);
    // The rules that the member was warned about.
    const [asked, ask] = useState<Rule[]>();
    const [busy, setBusy] = useState<"loading" | "saving" | undefined>("loading");
    const [refused, setRefused] = useState(false);
    const { status, tell, note } = useSettingsStatus();
    const act = useAction({ session });
    const open = useOpen();
    // The changes whose answer was lost, if any.
    const lost = useRef<RuleChange[]>(undefined);
    const current = useRef(draft);
    current.current = draft;

    const changes = base ? ruleChanges(base.rules, draft) : [];
    const dirty = !refused && (!!changes.length || lost.current !== undefined);
    const read = () => session.readChannelPermissions(id).catch(() => null);
    const nameOf = ({ type, id }: RuleTarget) => type === "role"
        ? server.roles?.find(role => role.id === id)?.name ?? (id === "everyone" ? "@everyone" : "a role")
        : server.members.find(member => member.id === id)?.name ?? "a member";
    const names = (targets: RuleTarget[]) => new Intl.ListFormat("en").format(targets.map(nameOf));

    function refuse(text: string) {
        setRefused(true);
        tell(text, true);
    }

    async function load(said?: string) {
        setBusy("loading");
        if (!said) note("Loading the permissions…");
        const found = await read();
        if (!open.current) return;
        setBusy(undefined);
        if (found === null) return tell("Couldn’t load the permissions.", true);
        if (!found) return refuse(gone);
        setBase(found);
        setDraft(found.rules);
        if (said) tell(said);
        else note();
    }
    useEffect(() => { void load(first); }, [id]);

    // What the community has now. Undefined after it has said why there is none.
    async function again() {
        const latest = await read();
        if (!open.current) return undefined;
        if (latest) return latest;
        if (latest === null) tell(unreachable, true);
        else refuse(gone);
        return undefined;
    }

    async function send(before: ChannelPermissions, now: Rule[]) {
        // What the changes start from, and what the community had last.
        let from = before.rules, latest = before;
        if (lost.current && JSON.stringify(lost.current) !== JSON.stringify(ruleChanges(from, now))) {
            const found = await again();
            if (!found) return;
            from = rulesAfterLost(before.rules, lost.current, found.rules);
            latest = found;
            setBase(found);
            setDraft(mine => mergeRules(mine, from, found.rules));
            lost.current = undefined;
            if (!ruleChanges(from, now).length) return tell("This is what the community has now.");
        }
        const wanted = ruleChanges(from, now);
        const result = await act({ action: "permissions", id, changes: wanted });
        if (!open.current) return;
        lost.current = result.state === "indeterminate" ? wanted : undefined;
        if (result.state === "indeterminate") {
            return tell("Couldn’t confirm whether your changes were saved. Save again to check. Nothing is saved twice.", true);
        }
        if (result.state === "saved") {
            const rules = applyRules(latest.rules, wanted);
            setBase({ ...latest, synced: false, rules });
            setDraft(mine => mergeRules(mine, now, rules));
            tell("Saved.");
            return onSaved();
        }
        if (result.state === "conflict") {
            const newest = await again();
            if (!newest) return;
            // A role that was deleted, or a member who left, can get no rule.
            // Trying again would never work.
            const missing = wanted.filter(change => change.type === "role" ? !newest.roles.some(role => role.id === change.id)
                : !server.members.some(member => member.id === change.id));
            const theirs = ruleChanges(from, newest.rules);
            const suspects = missing.length || theirs.length ? missing : wanted.filter(change => change.type === "member");
            if (suspects.length) {
                const keep = (rules: Rule[]) => suspects.reduce((all, target) => withBits(all, target, bitsFor(newest.rules, target)), rules);
                setAdded(all => all.filter(target => !suspects.some(item => ruleKey(item) === ruleKey(target))));
                setDraft(mine => keep(mergeRules(mine, latest.rules, newest.rules)));
                setBase(newest);
                tell(`Nothing was saved, because ${names(suspects)} ${suspects.length > 1 ? "are" : "is"} no longer here. What you set for ${suspects.length > 1 ? "them" : "it"} was removed. Check the rest and save again.`, true);
                return onSaved();
            }
            const left = ruleChanges(newest.rules, mergeRules(current.current, latest.rules, newest.rules)).length;
            setDraft(mine => mergeRules(mine, latest.rules, newest.rules));
            setBase(newest);
            tell(`Someone else changed the permissions of ${theirs.length ? names(theirs) : "this channel"} first. ` + (left
                ? "Your changes were not saved and are still here. Check them and save again." : "Nothing of yours is left to save."), true);
            return onSaved();
        }
        if (result.state === "denied") return tell(notYours, true);
        if (result.state === "full") return tell(failures.full!, true);
        if (result.state === "limited") return tell(limited(result.seconds), true);
        if (result.state === "invalid") return tell("The community refused these permissions. Change them and try again.", true);
        refuse(failures[result.state]!);
    }

    async function save(sure = false) {
        if (!base) return;
        // Repeating a lost save asks nothing new.
        if (warning && !sure && !lost.current) {
            ask(draft);
            return tell(warning, true);
        }
        ask(undefined);
        setBusy("saving");
        await send(base, draft);
        if (open.current) setBusy(undefined);
    }

    async function reset() {
        let latest = base;
        if (lost.current) {
            setBusy("loading");
            latest = await again();
            if (!open.current) return;
            setBusy(undefined);
            if (!latest) return;
            lost.current = undefined;
        }
        if (!base || !latest) return;
        setBase(latest);
        setDraft(latest.rules);
        tell(ruleChanges(base.rules, latest.rules).length ? "This is what the community has now." : "Your changes were undone.");
    }

    async function synchronize({ rules }: ChannelPermissions) {
        setBusy("saving");
        const result = await act({ action: "sync", id, from: rules });
        if (!open.current) return;
        setSyncing(false);
        if (result.state === "saved") {
            onSaved();
            return load("The permissions are those of the category again.");
        }
        if (result.state === "conflict") return load("Someone else changed the permissions here first, so nothing was done. Check them and try again.");
        setBusy(undefined);
        if (result.state === "missing" || result.state === "unauthorized") return refuse(failures[result.state]!);
        tell(result.state === "denied" ? notYours : result.state === "limited" ? limited(result.seconds)
            : failures[result.state] ?? unknown, true);
    }

    // Hiding a channel is hard to notice and, for whoever loses it, final.
    const me = session.memberId;
    const myRoles = server.members.find(member => member.id === me)?.roleIds ?? [];
    const seen = (rules: Rule[]) => !base || me === server.ownerId || allows({ rules, roles: base.roles }, me, myRoles, VIEW);
    const hides = !!base && settingOf(bitsFor(draft, everyone), VIEW) === "deny" && settingOf(bitsFor(base.rules, everyone), VIEW) !== "deny";
    const kind = base?.type === "category" ? "category and the channels that follow it" : "channel";
    const warning = base && !seen(draft) && seen(base.rules)
        ? `You will no longer see this ${kind}, and you can’t undo that yourself. Someone who still sees it has to let you in again.`
        : hides ? `Members will no longer see this ${kind}. Only the owner, administrators and the roles and members that you allow here will.` : undefined;
    const asking = !!warning && asked === draft;
    const permissionsGuard = { ...guard, revoked: guard.revoked || !server.can?.managePermissions };
    const readOnly = refused || guard.ended || permissionsGuard.revoked;
    const listed = Array.from(new Map([everyone, ...base?.rules ?? [], ...draft, ...added].map(({ type, id }) => [ruleKey({ type, id }), { type, id }])).values())
        .sort((one, other) => Number(one.type === "member") - Number(other.type === "member"));
    const shown = new Set(listed.map(ruleKey));
    const target = shown.has(ruleKey(selected)) ? selected : everyone;
    const bits = bitsFor(draft, target);
    const held = target.type === "member" ? server.members.find(member => member.id === target.id)?.roleIds ?? [] : [];
    const parent = base?.parent && (server.categories?.find(category => category.id === base.parent)?.name ?? "its category");
    const known = permissionsFor(base?.type ?? "category");
    const rest = known.reduce((other, { bit }) => other & ~(1n << bit), BigInt(bits.allow) | BigInt(bits.deny));
    const absent = (list: { id: string; name: string; }[] | undefined, type: RuleTarget["type"]) =>
        list?.filter(({ id }) => !shown.has(ruleKey({ type, id }))).map(({ id, name }) => <option key={id} value={ruleKey({ type, id })}>{name}</option>);

    function add(key: string) {
        const [type, ...rest] = key.split(":");
        const next = { type, id: rest.join(":") } as RuleTarget;
        if (!next.id) return;
        setAdded(before => [...before, next]);
        select(next);
    }

    return <SettingsForm guard={permissionsGuard} status={status} dirty={dirty} saving={busy === "saving"} stay={refused && !!base}
        blocked={busy !== undefined || asking || changes.length > MAX_RULE_CHANGES} onSave={() => void save()} onReset={() => void reset()}>
        <Button type="button" id="ic-channel-back" size="small" variant="secondary" onClick={() => guard.leave(() => back())}>Back to the channel</Button>
        {!base && !busy && !readOnly && <Button type="button" variant="secondary" onClick={() => void load()}>Try again</Button>}
        {base && <>
            <h2>Permissions of <bdi>{base.name}</bdi></h2>
            {asking && !readOnly && <div className="ic-channel-buttons" role="group" aria-label={warning}>
                <Button type="button" size="small" variant="secondary" onClick={() => ask(undefined)}>Keep editing</Button>
                <Button type="button" size="small" variant="dangerPrimary" disabled={busy !== undefined} onClick={() => void save(true)}>Hide it anyway</Button>
            </div>}
            {parent && (base.synced ? <Paragraph>These are the permissions of the category <bdi>{parent}</bdi>. Once you save a change here, this channel keeps its own.</Paragraph>
                : syncing ? <div className="ic-settings-field" role="group" aria-label="Use the permissions of the category">
                    <Paragraph>{base.rules.length ? <>The permissions set here for <bdi>{names(base.rules)}</bdi> will be lost.</>
                        : "Nothing is set here, so nothing is lost."} Those of <bdi>{parent}</bdi> will apply.
                        {me !== server.ownerId && " If they hide the channel from you, you can’t undo this yourself."}</Paragraph>
                    <div className="ic-channel-buttons">
                        <Button type="button" size="small" variant="secondary" onClick={() => setSyncing(false)}>Cancel</Button>
                        <Button type="button" size="small" variant="dangerPrimary" disabled={busy !== undefined || readOnly} onClick={() => void synchronize(base)}>Use the category’s permissions</Button>
                    </div>
                </div>
                : <Paragraph>This channel has its own permissions, apart from its category <bdi>{parent}</bdi>.{" "}
                    {!readOnly && <Button type="button" size="small" variant="secondary" onClick={() => guard.leave(() => setSyncing(true))}>Use those of the category</Button>}
                </Paragraph>)}
            <div className="ic-channel-buttons" role="group" aria-label="Roles and members">
                {listed.map(item => <Button key={ruleKey(item)} type="button" size="small" variant={ruleKey(item) === ruleKey(target) ? "primary" : "secondary"}
                    aria-pressed={ruleKey(item) === ruleKey(target)} onClick={() => select(item)}>{nameOf(item)}</Button>)}
            </div>
            {!readOnly && <select aria-label="Add a role or member" value="" onChange={event => add(event.currentTarget.value)}>
                <option value="">Add a role or member…</option>
                <optgroup label="Roles">{absent(server.roles, "role")}</optgroup>
                <optgroup label="Members">{absent(server.members, "member")}</optgroup>
            </select>}
            <h3><bdi>{nameOf(target)}</bdi></h3>
            {known.map(({ bit, name, detail }) => {
                const mine = hasPermission(base.own, bit);
                const usual = target.id === server.ownerId || inherits({ rules: draft, roles: base.roles }, target, held, bit);
                const help = "ic-permission-" + bit;
                return <fieldset key={name} className="ic-permission" disabled={readOnly || !mine} aria-describedby={help}>
                    <legend>{name}</legend>
                    <div id={help} className="ic-settings-help">
                        <span>{detail}</span>
                        {bit === SEND && base.type === "announcement" && <span>Posting in an announcement channel also needs Manage Messages.</span>}
                        {!mine && <span>You can’t change this, because you don’t have it here yourself.</span>}
                    </div>
                    <div>{settings.map(([setting, label]) => <label key={setting}>
                        <input type="radio" name={help} checked={settingOf(bits, bit) === setting}
                            onChange={() => setDraft(rules => withBits(rules, target, withSetting(bitsFor(rules, target), bit, setting)))} />
                        {setting === "inherit" ? `${label} (${usual ? "allowed" : "not allowed"})` : label}
                    </label>)}</div>
                </fieldset>;
            })}
            {rest !== 0n && <Paragraph>More is set here for <bdi>{nameOf(target)}</bdi> that Intercord does not use yet. It stays as it is.</Paragraph>}
            {changes.length > MAX_RULE_CHANGES && <Paragraph className="ic-settings-problem">Save at most {MAX_RULE_CHANGES} roles and members at once.</Paragraph>}
        </>}
    </SettingsForm>;
}
