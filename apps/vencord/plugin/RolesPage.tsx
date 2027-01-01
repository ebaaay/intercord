import { Button } from "@components/Button";
import { FormSwitch } from "@components/FormSwitch";
import { TextInput, useEffect, useRef, useState } from "@webpack/common";

import { useOpen } from "./channelActions";
import { problemText, TextField } from "./CommunityOverview";
import { type Role, type RoleAction, roleColor, rolePatch, type RoleResult, type RoleSettings, type RoleValues, roleValues } from "./membershipRoles";
import { hasPermission, knownRoleBits, rolePermissions, withPermission } from "./roleCatalog";
import { RoleMembers } from "./RoleMembers";
import { type IconDraft, RoleIconField, saveIcon } from "./RoleIconField";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

type Draft =
    | { kind: "create" | "edit"; id?: string; values: RoleValues; icon?: IconDraft; }
    | { kind: "delete"; id: string; }
    | { kind: "order"; ids: string[]; };
const empty: RoleValues = { name: "new role", color: null, hoist: false, permissions: "0" };
const nameOf = (role: Role) => problemText(role.name, 100, true) ? role.id === "everyone" ? "@everyone" : "Unnamed role (" + role.id + ")" : role.name;
const orderOf = (settings: RoleSettings) => settings.roles.filter(role => role.id !== "everyone").map(role => role.id);
const same = (first: string[], second: string[]) => first.join() === second.join();

export function RolesPage({ session, source, server, guard, onSaved }: SettingsPageProps) {
    const [members, showMembers] = useState(false);
    const [base, setBase] = useState<RoleSettings>();
    const [draft, setDraft] = useState<Draft>();
    const [review, setReview] = useState<RoleSettings>();
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState<{ action: RoleAction; id: string; }>();
    const { status, tell, note } = useSettingsStatus();
    const [preparing, setPreparing] = useState(false);
    const running = useRef(false);
    const formTitle = useRef<HTMLHeadingElement>(null);
    const open = useOpen();

    const authorized = () => !source.ended() && !!source.current().memberRoles && !!source.current().can?.editRoles;
    const request = (action?: RoleAction, id?: string): Promise<RoleResult> =>
        session.roleSettings(action, id).catch(() => ({ state: "indeterminate" }));
    async function read() {
        const result = await request();
        if (!open.current || !authorized()) return;
        if ("roles" in result) return result;
        if (result.state === "denied" || result.state === "unauthorized") {
            setBase(undefined);
            onSaved();
        }
        tell("Could not load roles.", true);
    }

    useEffect(() => {
        note("Loading roles…");
        void read().then(roles => { if (roles) { setBase(roles); note(); } });
    }, [session]);

    const role = draft && "id" in draft ? base?.roles.find(role => role.id === draft.id) : undefined;
    const view = draft?.kind === "order" ? undefined : draft?.kind;
    useEffect(() => { if (view) formTitle.current?.focus(); }, [view]);
    const before = role && roleValues(role);
    const values = draft && "values" in draft ? draft.values : undefined;
    const patch = before && values ? rolePatch(before, values) : undefined;
    const startingOrder = base ? orderOf(base) : [];
    const ids = draft?.kind === "order" ? draft.ids : startingOrder;
    const reorder = draft?.kind === "order" && !same(ids, startingOrder);
    const fixedRole = role?.id === "everyone";
    const rankLock = "Only roles below your highest role can be changed.";
    const canOrder = !reorder || ids.length === startingOrder.length && ids.every((id, index) =>
        id === startingOrder[index] || base?.roles.find(role => role.id === id)?.editable);
    const edit = draft?.kind === "edit" && (!patch || Object.keys(patch.to).length > 0);
    // The icon has a request of its own, which follows that of the other fields.
    const icon = draft?.kind === "edit" ? draft.icon : undefined;
    const dirty = !!pending || !!edit || icon !== undefined || !!reorder || draft?.kind === "create" || draft?.kind === "delete";
    const readOnly = guard.ended || !!guard.revoked || busy;
    const disabled = readOnly || !!pending || draft?.kind === "edit" && !role;
    const mask = BigInt(base?.own ?? "0");
    const permissionChange = values && (BigInt(values.permissions) ^ BigInt(before?.permissions ?? "0"));
    const blocked = readOnly || preparing || !base || !pending && (
        (draft?.kind === "edit" || draft?.kind === "delete") && !role?.editable ||
        draft?.kind === "order" && (!canOrder || !!review) ||
        !!values && (!!permissionChange && !!(permissionChange & ~(mask & knownRoleBits)) ||
            (draft?.kind === "create" || patch?.to.name !== undefined) && !!problemText(values.name, 100, true) ||
            values.color !== null && !roleColor(values.color))
    );

    function update(change: Partial<RoleValues>) {
        if (!disabled && draft && "values" in draft) setDraft({ ...draft, values: { ...draft.values, ...change } });
    }

    const rows = ids.flatMap(id => base?.roles.find(role => role.id === id) ?? []);
    const everyone = base?.roles.at(-1);
    const canMove = (index: number, step: number) =>
        !disabled && !review && rows[index]?.editable && rows[index + step]?.editable;

    function move(index: number, step: number) {
        if (!canMove(index, step)) return;
        const next = [...ids];
        [next[index], next[index + step]] = [next[index + step], next[index]];
        setDraft({ kind: "order", ids: next });
        note(`${nameOf(rows[index])} moved to position ${index + step + 1}.`);
    }

    async function save() {
        if (!authorized() || blocked || running.current) return;
        const action: RoleAction | undefined = pending?.action ?? (
            draft?.kind === "create" ? { action: "create", values: { ...draft.values, name: draft.values.name.trim() } }
                : draft?.kind === "delete" ? { action: "delete", id: draft.id }
                : reorder ? { action: "move", from: startingOrder, to: ids }
                : role && edit && patch ? { action: "update", id: role.id, ...patch } : undefined
        );
        if (!action && icon === undefined) return;
        running.current = true;
        setBusy(true);
        if (!action) {
            const problem = await saveIcon(source, role!.id, icon!);
            if (!open.current || !authorized()) return;
            if (!problem) {
                setDraft(undefined);
                setReview(undefined);
            }
            tell(problem ?? "Saved.", !!problem);
            onSaved();
            running.current = false;
            setBusy(false);
            return;
        }
        const attempt = pending ?? { action, id: crypto.randomUUID() };
        const result = await request(action, attempt.id);
        if (!open.current || !authorized()) return;
        if (!("state" in result) || result.state === "indeterminate") {
            setPending(attempt);
            tell("Could not confirm the change. Retry to check it.", true);
        } else {
            // A rate limit says nothing about an earlier attempt that may have worked, so its request ID has to stay.
            setPending(result.state === "limited" ? pending : undefined);
            if (result.state === "saved" || result.state === "conflict" || result.state === "denied") {
                const latest = await read();
                if (!open.current || !authorized()) return;
                if (result.state === "saved") {
                    const problem = action.action === "update" && icon !== undefined ? await saveIcon(source, action.id, icon) : undefined;
                    if (!open.current || !authorized()) return;
                    // With a problem, only the icon is still unsaved.
                    const now = latest ?? (problem && base ? { ...base, roles: base.roles.map(role => action.action === "update" && role.id === action.id ? { ...role, ...action.to } : role) } : undefined);
                    const saved = problem && action.action === "update" ? now?.roles.find(role => role.id === action.id) : undefined;
                    setBase(now);
                    setDraft(saved && { kind: "edit", id: saved.id, values: roleValues(saved), icon });
                    setReview(undefined);
                    if (problem) tell("The other changes were saved. " + problem, true);
                    else tell(latest ? "Saved." : "Saved. Reload to see the current roles.");
                } else if (latest) {
                    const alreadyMoved = action.action === "move" && same(action.to, orderOf(latest));
                    setReview(action.action === "create" || alreadyMoved ? undefined : latest);
                    if (alreadyMoved) setDraft(undefined);
                    if (action.action === "update") {
                        const fresh = latest.roles.find(role => role.id === action.id);
                        if (fresh && before && values) {
                            const changed = BigInt(before.permissions) ^ BigInt(values.permissions);
                            const permissions = String(BigInt(fresh.permissions) & ~changed | BigInt(values.permissions) & changed);
                            setDraft({ kind: "edit", id: fresh.id, values: { ...roleValues(fresh), ...action.to, permissions }, icon });
                        }
                    }
                    setBase(latest);
                    if (alreadyMoved) tell("The server already has this order.");
                    else tell(result.state === "denied" ? "The server refused the change."
                        : "The server changed first. Review the current values and your draft.", true);
                } else if (result.state === "denied") tell("The server refused the change.", true);
                onSaved();
            } else {
                tell(result.state === "limited" ? `Try again in ${result.seconds} seconds.`
                    : result.state === "full" ? "This server has reached its role limit."
                        : "The server refused the change.", true);
            }
        }
        running.current = false;
        setBusy(false);
    }

    function reset() {
        showMembers(false);
        setDraft(undefined);
        setReview(undefined);
        if (pending) {
            setBase(undefined);
            setPending(undefined);
            void read().then(latest => { if (latest) setBase(latest); });
        }
        tell("Your draft was reset.");
    }

    return <SettingsForm guard={guard} status={status} dirty={dirty} saving={busy} blocked={!!blocked}
        saveLabel={pending ? "Retry" : draft?.kind === "delete" ? "Confirm deletion" : "Save changes"} onSave={() => void save()} onReset={reset}>
        <h2 ref={formTitle} tabIndex={-1}>{view === "create" ? "Create role" : view === "edit" ? "Edit role" : view === "delete" ? "Delete role" : "Roles"}</h2>
        {review && <div className="ic-settings-field">
            <strong>Current server settings</strong>
            {draft?.kind === "order" ? <p>{review.roles.map(nameOf).join(", ")}</p>
                : role && <p><bdi>{nameOf(role)}</bdi> · {role.color ?? "No color"} · {role.hoist ? "Shown separately" : "Grouped with members"} · Permissions {rolePermissions.filter(({ bit }) => hasPermission(role.permissions, bit)).map(({ name }) => name).join(", ") || "None"}
                    {!!(BigInt(role.permissions) & ~knownRoleBits) && " and other stored permissions"}</p>}
            {!role && (draft?.kind === "edit" || draft?.kind === "delete") && <p>This role was deleted.</p>}
            {draft?.kind === "order" && <p>Reset to use the current order, then move the roles again.</p>}
        </div>}
        {draft?.kind === "delete" ? <p>Delete <bdi>{role ? nameOf(role) : draft.id}</bdi>? This removes it from all members and channel overrides.</p>
            : values ? <>
                <Button type="button" variant="secondary" disabled={dirty || disabled} onClick={reset}>Back to roles</Button>
                {!!role && <Button type="button" variant="secondary" disabled={dirty || disabled}
                    onClick={() => showMembers(!members)}>{members ? "Role settings" : "Members"}</Button>}
                {members && role ? <RoleMembers key={role.id} source={source} role={role.id} /> : <>
                    {role?.editable === false && <p>{rankLock}</p>}
                    {fixedRole && <p>@everyone has a fixed name and no color or separate members group.</p>}
                    <TextField id="ic-role-name" label="Role name" value={values.name} max={100}
                        problem={problemText(values.name, 100, true)}
                        readOnly={disabled || !!role && (!role.editable || role.id === "everyone")} onChange={name => update({ name })} />
                    {!fixedRole && <><section className="ic-settings-field">
                        <label htmlFor="ic-role-color">Role color</label>
                        <TextInput id="ic-role-color" aria-label="Role color" value={values.color ?? ""} placeholder="#5865F2" maxLength={7}
                            readOnly={disabled || role?.editable === false} onChange={color => update({ color: color || null })} />
                    </section>
                    {role?.editable && <RoleIconField key={role.id} {...{ id: role.id, source, server, tell, disabled: disabled || preparing }} draft={icon} preparing={setPreparing}
                        choose={next => setDraft(current => current?.kind === "edit" && current.id === role.id ? { ...current, icon: next } : current)} />}
                    <FormSwitch title="Display role members separately" value={values.hoist}
                        disabled={disabled || role?.editable === false} onChange={hoist => update({ hoist })} /></>}
                    <h3>Permissions</h3>
                    {rolePermissions.map(({ bit, name, detail }) => <FormSwitch key={String(bit)} title={name} description={hasPermission(mask.toString(), bit) ? detail : detail + " You need this permission to change it."}
                        value={hasPermission(values.permissions, bit)} disabled={disabled || role?.editable === false || !hasPermission(mask.toString(), bit)}
                        onChange={on => update({ permissions: withPermission(values.permissions, bit, on) })} />)}
                    {!!(BigInt(values.permissions) & ~knownRoleBits) && <p>Other stored permissions are read-only.</p>}
                    {role?.editable && role.id !== "everyone" && <Button type="button" variant="dangerSecondary" disabled={dirty || disabled}
                        onClick={() => setDraft({ kind: "delete", id: role.id })}>Delete role</Button>}
                </>}
            </> : base ? <>
                <Button type="button" disabled={dirty || disabled || base.roles.length >= 250}
                    onClick={() => setDraft({ kind: "create", values: empty })}>Create role</Button>
                <ul className="ic-channel-list" aria-label="Roles, highest first">
                    {[...rows, ...everyone ? [everyone] : []].map((entry, index) => <li key={entry.id} className="ic-channel-row">
                        <button type="button" aria-disabled={dirty || disabled}
                            onClick={() => !dirty && !disabled && setDraft({ kind: "edit", id: entry.id, values: roleValues(entry) })}
                            onKeyDown={event => {
                                if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
                                    event.preventDefault();
                                    move(index, event.key === "ArrowUp" ? -1 : 1);
                                }
                            }}><bdi>{nameOf(entry)}</bdi>{entry.color && <span> {entry.color}</span>}</button>
                        {entry.id !== "everyone" && [-1, 1].map(step => <button key={step} type="button"
                            title={!entry.editable || rows[index + step]?.editable === false ? rankLock : undefined}
                            aria-label={`Move ${nameOf(entry)} ${step < 0 ? "up" : "down"}`} aria-disabled={!canMove(index, step)}
                            onClick={() => move(index, step)}>{step < 0 ? "↑" : "↓"}</button>)}
                    </li>)}
                </ul>
            </> : <Button type="button" disabled={disabled} onClick={() => void read().then(latest => { if (latest) setBase(latest); })}>Reload roles</Button>}
    </SettingsForm>;
}
