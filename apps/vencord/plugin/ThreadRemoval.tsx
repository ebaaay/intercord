import type { RenderModalProps } from "@vencord/discord-types";
import { closeModal, Menu, Modal, openModal, useLayoutEffect, useRef, useState } from "@webpack/common";

import type { Member } from "./chat";
import { cancel, discordText } from "./discordText";
import type { ThreadMembers } from "./membershipThreads";
import type { MenuOrigin } from "./ModerationMenu";
import type { Room } from "./room";
import { changeProblem, unclearChange } from "./threadMemberChanges";
import type { Change } from "./ThreadMembers";
import type { ViewIds } from "./viewIds";

interface Removal { may: (member: string) => boolean; remove: (member: string) => ReturnType<Change>; dialog?: string; }

// Member menus open outside the thread, so they find it here by the community's IDs.
const removals = new WeakMap<ViewIds, Removal>();

export function useThreadRemoval({ ids, session }: Room, list: ThreadMembers | undefined, change: Change) {
    const latest = useRef({ list, change });
    latest.current = { list, change };
    const possible = !!list?.canRemove;
    useLayoutEffect(() => {
        if (!possible) return;
        const removal: Removal = {
            may: member => member !== session?.memberId && !!latest.current.list?.members.some(({ id }) => id === member),
            remove: member => latest.current.change(member, false)
        };
        removals.set(ids, removal);
        return () => {
            if (removals.get(ids) === removal) removals.delete(ids);
            if (removal.dialog) closeModal(removal.dialog);
        };
    }, [ids, possible]);
}

export const canRemoveFromThread = (ids: ViewIds, member: string) => !!removals.get(ids)?.may(member);

export function threadRemovalItem(ids: ViewIds, { id, name }: Pick<Member, "id" | "name">, from: MenuOrigin) {
    const removal = removals.get(ids);
    if (!removal?.may(id)) return null;
    return <Menu.MenuItem id="ic-thread-remove" label={discordText("27xWaT", `Remove ${name} from Thread`, { user: name })} color="danger" action={() => {
        from.close?.();
        // The menu can outlive the thread, the right to remove or the member's place in it.
        if (removals.get(ids) !== removal || !removal.may(id)) return from.restoreFocus?.();
        removal.dialog = openModal(modal => <RemoveConfirmation modal={modal} name={name} remove={() => removal.remove(id)} />, {
            onCloseCallback() {
                removal.dialog = undefined;
                from.restoreFocus?.();
            }
        });
    }} />;
}

function RemoveConfirmation({ modal, name, remove }: { modal: RenderModalProps; name: string; remove: () => ReturnType<Change>; }) {
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string>();
    async function confirm() {
        if (busy) return;
        setBusy(true);
        setProblem(undefined);
        const said = await remove().then(result => result === "busy" ? "Another change is still running. Try again." : changeProblem(result, name), unclearChange);
        if (!said) return modal.onClose();
        setBusy(false);
        setProblem(said);
    }
    return <Modal {...modal} role="alertdialog" title={discordText("ZPm8jN", "Remove from Thread?")}
        subtitle={`Are you sure you want to remove ${name} from this Thread?`}
        notice={problem ? { message: problem, type: "critical", role: "alert" } : undefined}
        actions={[
            { text: cancel(), variant: "secondary", onClick: modal.onClose, disabled: busy },
            { text: discordText("N86XcP", "Remove"), variant: "critical-primary", onClick: confirm, loading: busy, disabled: busy }
        ]} />;
}
