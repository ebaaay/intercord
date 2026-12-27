import { hasInvite } from "./inviteCodes";

// Always present, so that screen readers notice the text when it appears.
export function InviteWarning({ text }: { text: string; }) {
    const found = hasInvite(text);
    return <div aria-live="polite" className={found ? "ic-status" : undefined}>
        {found && "This message contains an invite. Everyone who can read it can use the invite."}
    </div>;
}
