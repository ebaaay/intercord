import { getIntlMessage } from "@utils/discord";
import type { RenderModalProps } from "@vencord/discord-types";
import { findExportedComponentLazy } from "@webpack";
import { closeModal, Modal, openModal, useLayoutEffect, useRef, useState } from "@webpack/common";

import type { Message } from "./chat";
import { cancel, discordText } from "./discordText";
import { timeLeft } from "./membershipPolls";
import type { Polling } from "./PollCard";

export const EndPollIcon = findExportedComponentLazy("ClockXIcon");
export const endPollLabel = () => discordText("grdwwt", "End Poll Now");

function EndPollConfirmation({ modal, end }: { modal: RenderModalProps; end: () => Promise<void>; }) {
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    async function confirm() {
        if (busy) return;
        setBusy(true);
        setFailed(false);
        try {
            await end();
            modal.onClose();
        } catch {
            // Ending it once more changes nothing, so the same button tries again.
            setBusy(false);
            setFailed(true);
        }
    }
    return <Modal {...modal} role="alertdialog" title={discordText("+rfkTK", "End Poll Now?")}
        subtitle={discordText("H2I1gL", "This will close the poll immediately and reveal the results.")}
        notice={failed ? { message: getIntlMessage("INLINE_NOTICE_GENERIC_ERROR"), type: "critical", role: "alert" } : undefined}
        actions={[
            { text: cancel(), variant: "secondary", onClick: modal.onClose, disabled: busy },
            { text: discordText("BddRzS", "Okay"), variant: "primary", onClick: confirm, loading: busy, disabled: busy }
        ]} />;
}

// Only the author ends a poll, and only once. When it closes meanwhile, or the
// message goes, there is nothing left to confirm.
export function useEndPoll(message: Message, polls: Polling | undefined, restoreFocus?: () => void) {
    const { poll } = message;
    const possible = !!poll && !poll.ended && !!polls?.allowed;
    const dialog = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        if (possible) return () => {
            if (dialog.current) closeModal(dialog.current);
        };
    }, [possible]);
    if (!possible || !timeLeft(poll.endsAt)) return;
    return () => {
        dialog.current = openModal(modal => <EndPollConfirmation modal={modal} end={() => polls.end(message)} />, {
            onCloseCallback() {
                dialog.current = undefined;
                restoreFocus?.();
            }
        });
    };
}
