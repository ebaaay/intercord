// A channel that something outside the open view asks for, such as a clicked
// alert. The sidebar opens its community, and that view then takes it.
interface Place { accountId: string; address: string; channel: string; }

let wanted: Place | undefined;
const listeners = new Set<() => void>();

export function askForPlace(place: Place) {
    wanted = place;
    for (const notify of [...listeners]) notify();
}

export const wantedPlace = () => wanted;

export function takeChannel(accountId: string, address: string) {
    if (wanted?.accountId !== accountId || wanted.address !== address) return;
    const { channel } = wanted;
    wanted = undefined;
    return channel;
}

export function subscribePlaces(notify: () => void) {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
}
