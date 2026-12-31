import "./audit.css";

import { Button } from "@components/Button";
import type { ScrollerBaseRef } from "@vencord/discord-types";
import { ScrollerAuto, Select, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { auditActions, auditDetails, auditHeadline, auditLabel, Chevron, UnknownIcon } from "./auditText";
import { MemberAvatar } from "./DiscordMessage";
import { discordText } from "./discordText";
import { forumMemberName } from "./memberProfile";
import { type AuditEntry, type AuditPage, auditTime } from "./membershipAudit";
import { useSecondsLeft } from "./RateLimitNotice";
import { formatWait, RateLimitedResponse, type ActiveLimit } from "./rateLimit";
import type { Directory } from "./room";
import { StatusBox, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";

function Filter<T extends string | number>({ label, options, value, change }: {
    label: string; options: { label: string; value: T; }[]; value: T; change: (value: T) => void;
}) {
    // Vencord types the label of a Select as a boolean.
    return <Select options={options} isSelected={option => option === value} select={change} serialize={String}
        closeOnSelect {...{ "aria-label": label } as object} />;
}

// What the log can report about a community. New messages change the directory
// too, and must not make the page ask again.
function shape({ catalogRevision, name, ownerId, roles, categories, channels, members }: Directory) {
    return JSON.stringify([catalogRevision, name, ownerId, roles, categories, channels.map(({ id, name, type }) => [id, name, type]),
        members.map(({ id, generation, roleIds }) => [id, generation, roleIds])]);
}

function Row({ entry, server, dates }: { entry: AuditEntry; server: Directory; dates: Intl.DateTimeFormat; }) {
    const [open, setOpen] = useState(false);
    const action = auditActions.get(entry.action);
    const Icon = action?.icon ?? UnknownIcon;
    const details = auditDetails(entry, server);
    const actor = server.members.find(member => member.id === entry.userId);
    const time = auditTime(entry.id);
    const head = <>
        <span className="ic-audit-icon" data-tone={action?.tone} aria-hidden="true"><Icon size="sm" color="currentColor" /></span>
        {actor && <MemberAvatar member={actor} size={32} />}
        <span className="ic-audit-text">
            <span>{auditHeadline(entry, server)}</span>
            <time dateTime={new Date(time).toISOString()}>{dates.format(time)}</time>
        </span>
    </>;
    return <li>
        {details.length ? <button type="button" className="ic-audit-head" aria-expanded={open} onClick={() => setOpen(!open)}>
            {head}<span className="ic-audit-chevron" aria-hidden="true"><Chevron size="sm" /></span>
        </button> : <div className="ic-audit-head">{head}</div>}
        {open && <ol className="ic-audit-changes">{details.map((line, index) => <li key={index}>{line}</li>)}</ol>}
    </li>;
}

interface Attempt { key: string; revision: string; before?: string; }

export function AuditLogPage(props: SettingsPageProps) {
    if (props.guard.ended || props.guard.revoked) return null;
    return <OpenAuditLog {...props} />;
}

function OpenAuditLog({ session, server, onRevoked }: SettingsPageProps) {
    const [actor, setActor] = useState("");
    const [action, setAction] = useState(0);
    const [view, setView] = useState<AuditPage & { key: string; }>();
    const [attempt, setAttempt] = useState<Attempt>();
    const spent = useRef<Attempt | undefined>(undefined);
    const [pagerFocused, setPagerFocused] = useState(false);
    const [busy, setBusy] = useState(true);
    const [failed, setFailed] = useState(false);
    const [denied, setDenied] = useState(false);
    const [limit, setLimit] = useState<ActiveLimit>();
    const seconds = useSecondsLeft(limit, {});
    const deadline = useRef(0);
    const { status, note } = useSettingsStatus();
    const latest = useRef({ view, onRevoked });
    latest.current = { view, onRevoked };
    const inFlight = useRef(Promise.resolve());
    const seen = useRef(new Set<string>());
    const scroller = useRef<ScrollerBaseRef>(null);
    const key = actor + ":" + action;
    const revision = useMemo(() => shape(server), [server]);
    const current = view?.key === key ? view : undefined;
    const cursor = attempt && attempt !== spent.current && attempt.key === key && attempt.revision === revision ? attempt.before : undefined;
    const dates = useMemo(() => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }), []);

    useEffect(() => {
        if (denied) return;
        let cancelled = false;
        setBusy(true);
        // Filter or directory changes replace queued reads. The current read
        // can finish, but only the latest effect can display its response.
        inFlight.current = inFlight.current.then(async () => {
            if (cancelled) return;
            if (performance.now() < deadline.current) {
                setBusy(false);
                setFailed(true);
                return;
            }
            const before = cursor;
            try {
                const page = await session.auditLog({ ...actor && { actor }, ...action && { action }, ...before && { before } });
                if (cancelled) return;
                if (!page) {
                    setView(undefined);
                    setDenied(true);
                    latest.current.onRevoked?.();
                    return;
                }
                // A successful refresh also replaces any pending retry for the previous list.
                spent.current = attempt;
                for (const { userId } of page.entries) if (userId) seen.current.add(userId);
                const shown = latest.current.view;
                const current = shown?.key === key ? shown : undefined;
                const overlap = current?.entries.length ? page.entries.findIndex(entry => entry.id === current.entries[0].id) : -1;
                setView(before && current ? { key, next: page.next, entries: [...current.entries, ...page.entries] } :
                    overlap >= 0 && current ? { ...current, entries: [...page.entries.slice(0, overlap), ...current.entries] } : { key, ...page });
                setFailed(false);
                setLimit(undefined);
                note();
            } catch (error) {
                if (error instanceof RateLimitedResponse) {
                    deadline.current = error.limited.until;
                    setLimit(error.limited);
                }
                if (cancelled) return;
                setFailed(true);
                if (!(error instanceof RateLimitedResponse)) note("Couldn’t load the audit log.");
            } finally {
                if (!cancelled) setBusy(false);
            }
        });
        return () => { cancelled = true; };
    }, [session, key, revision, attempt, denied]);

    const more = !!current?.next && !busy && !failed && !denied;
    function loadMore() {
        if (current?.next && more && (scroller.current?.getDistanceFromBottom() ?? Infinity) < 200) {
            setAttempt({ key, revision, before: current.next });
        }
    }

    const canPage = !busy && !seconds && (more || failed);
    if (denied) return <p role="status">You can no longer see the audit log.</p>;
    const label = discordText("SPWLyT", "Audit Log");
    const people = [...new Set([...server.members.map(member => member.id), ...seen.current])]
        .map(id => ({ label: forumMemberName(server.members, id), value: id }));
    return <section className="ic-settings">
        <StatusBox {...status} />
        <ScrollerAuto ref={scroller} onScroll={loadMore} className="ic-settings-scroll ic-audit-scroll">
            <div className="ic-audit-toolbar">
                <h2>{label}</h2>
                <Button type="button" variant="secondary" disabled={busy || !!seconds} onClick={() => setAttempt({ key, revision })}>Refresh</Button>
            </div>
            <div className="ic-audit-filters">
                <Filter label={discordText("hxnY/q", "Filter by User")} value={actor}
                    change={value => { setAttempt(undefined); setActor(value); }}
                    options={[{ label: discordText("ZRFdsL", "All Users"), value: "" }, ...people]} />
                <Filter label={discordText("rautds", "Filter by Action")} value={action}
                    change={value => { setAttempt(undefined); setAction(value); }}
                    options={[{ label: discordText("QxEVcv", "All Actions"), value: 0 }, ...[...auditActions.keys()].map(value => ({ label: auditLabel(value), value }))]} />
            </div>
            {seconds > 0 && <p role="status">Try the audit log again in {formatWait(seconds)}.</p>}
            {current?.next === null && !current.entries.length && !failed && !busy &&
                <div className="ic-audit-empty">{actor || action ? "No matching entries" : "No audit entries yet"}</div>}
            <ol className="ic-audit" aria-label={label} aria-busy={busy}>
                {current?.entries.map(entry => <Row key={entry.id} entry={entry} server={server} dates={dates} />)}
            </ol>
            <div>
                {(current?.next || failed || pagerFocused) && <Button type="button" variant="secondary" aria-disabled={!canPage}
                    onFocus={() => setPagerFocused(true)} onBlur={() => setPagerFocused(false)}
                    onClick={() => { if (canPage) setAttempt({ key, revision, before: failed ? cursor : current?.next ?? undefined }); }}>
                    {busy ? "Loading…" : failed ? "Try again" : more ? discordText("Q/LSXp", "Load More") : "No more entries"}
                </Button>}
            </div>
        </ScrollerAuto>
    </section>;
}
