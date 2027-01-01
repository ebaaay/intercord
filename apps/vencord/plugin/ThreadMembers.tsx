import { Button } from "@components/Button";
import { Popout, TextInput, useLayoutEffect, useRef, useState } from "@webpack/common";

import type { ChannelRecord } from "./ChannelView";
import type { Member } from "./chat";
import { ColoredName } from "./ColoredName";
import { MemberAvatar } from "./DiscordMessage";
import { discordText } from "./discordText";
import { RowList, useListItem } from "./listNavigator";
import { MemberList } from "./MemberList";
import { escapeFirst } from "./messageKeys";
import type { ThreadMembers } from "./membershipThreads";
import type { Room } from "./room";
import { LockIcon } from "./ThreadList";
import { changeProblem, unclearChange, type useThreadMembers } from "./threadMemberChanges";

export type Change = ReturnType<typeof useThreadMembers>["change"];

const SHOWN = 50;
const folded = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

function found(people: Member[], query: string) {
    const wanted = folded(query.trim().replace(/^@/, ""));
    return people.filter(({ name, profile }) => [name, profile?.global_name, profile?.username].some(text => text && folded(text).includes(wanted)))
        .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}

function Candidate({ person, pictures, add }: { person: Member; pictures?: Set<string>; add: () => void; }) {
    return <li><button {...useListItem(person.id)} role={undefined} className="ic-thread-candidate" onClick={add}>
        <MemberAvatar member={person} size={32} cached={src => pictures?.has(src) === true} />
        <bdi className="ic-ellipsis"><ColoredName member={person} /></bdi>
    </button></li>;
}

// Discord only adds people with a mention in the thread. That works here too.
function AddMembers({ people, pictures, change, close }: { people: Member[]; pictures?: Set<string>; change: Change; close: () => void; }) {
    const [query, setQuery] = useState("");
    const [news, setNews] = useState<{ text: string; problem?: boolean; }>({ text: "" });
    const field = useRef<HTMLInputElement>(null);
    const open = useRef(true);
    useLayoutEffect(() => {
        open.current = true;
        field.current?.focus();
        return () => { open.current = false; };
    }, []);
    const label = discordText("LR+Ptf", "Add Members"), matches = found(people, query);
    async function add({ id, name }: Member) {
        setNews({ text: "" });
        const said = await change(id, true).then(result => {
            const problem = result === "busy" ? undefined : changeProblem(result, name);
            return problem ? { text: problem, problem: true } : { text: result === "busy" ? "" : `${name} was added.` };
        }, error => ({ text: unclearChange(error), problem: true }));
        if (!open.current) return;
        setNews(said);
        // The row goes away with the next list.
        field.current?.focus();
    }
    return <section role="dialog" aria-label={label} className="ic-threads ic-thread-add ic-search-results" onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
    }}>
        <TextInput value={query} onChange={setQuery} aria-label="Search members" placeholder="Search members" inputRef={field} />
        <RowList id="intercord-thread-add" label={label} className="ic-thread-candidates">
            {matches.slice(0, SHOWN).map(person => <Candidate key={person.id} person={person} pictures={pictures} add={() => void add(person)} />)}
        </RowList>
        <p role="status">{!news.problem && news.text || (matches.length ? matches.length > SHOWN && "Type a name to find more people." : "Nobody else here has this name.")}</p>
        <p role="alert">{news.problem && news.text}</p>
    </section>;
}

// The member list of a private thread, with Discord's note on who sees it.
export function ThreadMemberList({ room, record, list, change }: { room: Room; record: ChannelRecord; list?: ThreadMembers; change: Change; }) {
    const { server, ids } = room;
    const [adding, setAdding] = useState(false);
    const anchor = useRef<HTMLSpanElement>(null);
    const close = (focus = true) => {
        setAdding(false);
        if (focus) anchor.current?.querySelector<HTMLElement>("button")?.focus();
    };
    const offered = adding && !!list?.canAdd;
    useLayoutEffect(() => offered ? escapeFirst("pins", close) : undefined, [offered]);
    const inside = new Set(list?.members.map(({ id }) => id));
    return <div className="ic-thread-members">
        <div className="ic-thread-about">
            <strong><LockIcon size="xxs" color="currentColor" aria-hidden /> {discordText("BTLTAs", "Private")}</strong>
            <p>{discordText("Hsd8hC", "Only people you invite and moderators can see this thread.")}</p>
            {list?.canAdd && <span ref={anchor}>
                <Button size="small" variant="secondary" aria-haspopup="dialog" aria-expanded={offered} onClick={() => adding ? close() : setAdding(true)}>
                    {discordText("LR+Ptf", "Add Members")}
                </Button>
                {offered && <Popout targetElementRef={anchor} shouldShow position="left" nudgeAlignIntoViewport animation={Popout.Animation.NONE}
                    onRequestClose={() => close(false)} renderPopout={() => <AddMembers change={change} close={close} pictures={room.avatarReceipts}
                        people={server.members.filter(({ id }) => !inside.has(id))} />}>{() => null}</Popout>}
            </span>}
        </div>
        {list ? <MemberList channel={record} ids={ids} find={() => {}} people={server.members.filter(({ id }) => inside.has(id))} />
            : <div className="ic-loading" role="status">Loading members…</div>}
    </div>;
}
