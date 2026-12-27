import { Button } from "@components/Button";
import { TextInput, useEffect, useMemo, useRef, useState } from "@webpack/common";

import { accountKey, type Ban } from "./membershipModeration";
import { openModeration } from "./ModerationDialog";
import { SettingsForm, type SettingsPageProps, useSettingsStatus } from "./SettingsParts";
import { snowflake } from "./validation";

// The host sends 100 at a time. Read this many pages without being asked.
const PAGES = 10;

const accountName = (discordId: string) => "Discord account " + discordId;

function memberName(id: string) {
    return id.startsWith("d_") ? accountName(id.slice(2)) : "Member " + id.slice(2, 10);
}

function validId(value: string) {
    try {
        return !!snowflake(value);
    } catch {
        return false;
    }
}

export function matchesBan(ban: Ban, search: string) {
    const words = search.toLowerCase().trim();
    return [ban.discordId, ban.member, memberName(ban.member), ban.reason].some(text => text?.toLowerCase().includes(words));
}

export function BansPage({ session, source, server, guard }: SettingsPageProps) {
    const [bans, setBans] = useState<Ban[]>([]);
    const [more, setMore] = useState(true);
    const [busy, setBusy] = useState(false);
    const [search, setSearch] = useState("");
    const [account, setAccount] = useState("");
    const { status, tell, note } = useSettingsStatus();
    const closed = useRef(false);
    // Where the next page starts. Not the end of the list, because a ban can be
    // removed from that while the rest still loads.
    const last = useRef<string | undefined>(undefined);

    async function load() {
        setBusy(true);
        note("Loading the bans…");
        let next = true;
        try {
            for (let page = 0; next && page < PAGES; page++) {
                const answer = await session.bans(last.current);
                if (closed.current) return;
                if (!answer) return tell("You can no longer see the bans.", true);
                last.current = answer.bans.at(-1)?.member ?? last.current;
                next = answer.more;
                setBans(current => [...current, ...answer.bans]);
            }
            setMore(next);
            note();
        } catch {
            if (!closed.current) tell(last.current ? "Couldn’t load all bans. The list below is not complete." : "Couldn’t load the bans.", true);
        } finally {
            if (!closed.current) setBusy(false);
        }
    }

    function banAccount() {
        const discordId = account.trim();
        // Rank protects a member, also when they are named by Discord ID.
        const member = server.members.find(person => person.discordId === discordId);
        openModeration(source, member ?? { id: accountKey(discordId), name: accountName(discordId), discordId }, "ban", { onDone: () => {
            setAccount("");
            setBans([]);
            last.current = undefined;
            void load().then(() => tell(`${member?.name ?? accountName(discordId)} was banned.`));
        } });
    }

    useEffect(() => {
        closed.current = false;
        void load();
        return () => { closed.current = true; };
    }, [session]);

    const found = useMemo(() => bans.filter(ban => matchesBan(ban, search)), [bans, search]);
    const names = useMemo(() => new Map(server.members.map(member => [member.id, member.name])), [server]);
    const dates = useMemo(() => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }), []);

    return <SettingsForm guard={guard} status={status} dirty={false} saving={false} onSave={() => {}} onReset={() => {}}>
        <h2>Bans</h2>
        <section className="ic-settings-field">
            <label htmlFor="ic-bans-search">Search</label>
            <TextInput id="ic-bans-search" value={search} maxLength={null} onChange={setSearch}
                placeholder="Discord ID, member or reason" aria-label="Search bans" aria-describedby="ic-bans-count" />
            <div id="ic-bans-count" className="ic-settings-help" role="status">
                {search.trim() ? `${found.length} of ${bans.length} loaded bans match.` : `${bans.length}${more ? " loaded" : ""} ${bans.length === 1 ? "ban" : "bans"}`}
            </div>
        </section>
        <section className="ic-settings-field">
            <label htmlFor="ic-bans-account">Ban by Discord user ID</label>
            <div className="ic-bans-account">
                <TextInput id="ic-bans-account" value={account} maxLength={null} onChange={setAccount}
                    aria-label="Ban by Discord user ID" aria-invalid={!!account.trim() && !validId(account.trim())} aria-describedby="ic-bans-account-help" />
                <Button type="button" variant="dangerPrimary" disabled={busy || guard.ended || !validId(account.trim())} onClick={banAccount}>Ban…</Button>
            </div>
            <div id="ic-bans-account-help" className={account.trim() && !validId(account.trim()) ? "ic-settings-problem" : "ic-settings-help"}>
                {account.trim() && !validId(account.trim()) ? "A Discord user ID has digits only." : "Also for someone who never was here. Discord shows the ID of a user with Developer Mode on."}
            </div>
        </section>
        {!busy && !more && !bans.length && <p>Nobody is banned.</p>}
        <ul className="ic-bans">
            {found.map(ban => {
                const name = memberName(ban.member);
                return <li key={ban.member}>
                    <div>
                        <strong>{name}</strong>
                        <span>{ban.member.startsWith("d_") ? "Was not a member" : ban.discordId ? "Discord ID " + ban.discordId : "Discord ID unknown"}</span>
                        <span>{ban.reason === null ? "No reason given" : <>Reason: <bdi>{ban.reason}</bdi></>}</span>
                        <span>Banned {dates.format(ban.at)} by <bdi>{names.get(ban.by) ?? memberName(ban.by)}</bdi></span>
                    </div>
                    <Button type="button" variant="secondary" disabled={guard.ended} aria-label={"Remove ban of " + name}
                        onClick={() => openModeration(source, {
                            id: ban.member, name, discordId: ban.discordId ?? undefined,
                            alike: bans.some(other => other.member !== ban.member && memberName(other.member) === name)
                        }, "unban", { onDone: () => {
                            setBans(current => current.filter(entry => entry.member !== ban.member));
                            tell(`${name} is no longer banned.`);
                        } })}>Remove ban</Button>
                </li>;
            })}
        </ul>
        {more && !busy && !guard.ended && <Button type="button" variant="secondary" onClick={() => void load()}>
            {bans.length ? "Load more" : "Try again"}
        </Button>}
    </SettingsForm>;
}
