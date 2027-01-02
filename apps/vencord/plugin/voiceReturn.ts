// The way back to the channel of the call, from wherever the member is.
type Target = { address: string; channelId: string; };
let wanted: Target | undefined;
const listeners = new Set<(target: Target) => void>();

export function returnToCall({ address, channelId }: Target) {
    wanted = { address, channelId };
    for (const listener of [...listeners]) listener(wanted);
}

export function onReturnToCall(listener: (target: Target) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** The channel that the view of this community should open with, once. */
export function takeReturn(address: string) {
    if (wanted?.address !== address) return undefined;
    const { channelId } = wanted;
    wanted = undefined;
    return channelId;
}
