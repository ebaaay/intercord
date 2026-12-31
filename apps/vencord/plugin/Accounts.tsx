import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import { useEffect, useRef, useState } from "@webpack/common";

import { CommunityIcon } from "./CommunityIcon";
import { membership } from "./api";
import { forgetCommunity } from "./memberLifetime";
import { forumMemberName } from "./memberProfile";
import { membersAt } from "./SettingsScreen";
import { memberVisits } from "./Workspace";

type SignedIn = Awaited<ReturnType<NonNullable<typeof membership>["signedIn"]>>[number];

// Every community where this device is signed in, open or not.
export function Accounts() {
    const [rows, setRows] = useState<SignedIn[]>();
    const [news, setNews] = useState("");
    const status = useRef<HTMLDivElement>(null);
    const load = () => membership?.signedIn().then(setRows, () => setRows([]));
    useEffect(() => { void load(); }, []);
    if (!membership) return null;

    async function signOut({ address, name }: SignedIn) {
        // The button goes away. The community behind must not take the focus.
        status.current?.focus();
        const visit = memberVisits.get(address);
        if (visit) await visit.signOut();
        else await forgetCommunity(address);
        setNews(`Signed out of ${name} on this device. Your membership and other devices are unchanged.`);
        await load();
    }

    return <section className="ic-accounts" aria-label="Signed-in communities">
        <Paragraph weight="medium">Signed-in communities</Paragraph>
        <div ref={status} role="status" tabIndex={-1}>{news || rows?.length === 0 && "You aren’t signed in to a community on this device."}</div>
        {!!rows?.length && <ul>{rows.map(row => <li key={row.address}>
            <div>
                <strong><CommunityIcon address={row.address} name={row.name} host={row} /> <bdi>{row.name}</bdi></strong>
                <span><bdi>{forumMemberName(membersAt(row.address), row.memberId)}</bdi> · <bdi>{row.origin}</bdi></span>
            </div>
            <Button size="small" variant="secondary" aria-label={`Sign out of ${row.name}`} onClick={() => signOut(row)}>Sign out</Button>
        </li>)}</ul>}
    </section>;
}
