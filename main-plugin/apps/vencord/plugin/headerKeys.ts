type InviteKey = Pick<KeyboardEvent, "key" | "repeat" | "preventDefault" | "stopPropagation">;

export function handleInviteKey(event: InviteKey, isInvite: () => boolean, onInvite: () => void) {
    if ((event.key !== "Enter" && event.key !== " ") || !isInvite()) return;
    event.stopPropagation();
    event.preventDefault();
    // Repeats still belong to Intercord, not the native invite handler.
    if (!event.repeat) onInvite();
}
