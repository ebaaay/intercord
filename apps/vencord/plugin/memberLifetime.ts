// When a community that stayed signed in is over although no view is open.
import { membership } from "./api";
import { dropDrafts } from "./draftStore";

// Undefined after logging out of Discord or switching the plugin off.
export function keepOnlyAccount(accountId?: string) {
    membership?.account(accountId).catch(() => {});
    dropDrafts(place => place.accountId !== accountId);
}

export function forgetCommunity(address: string) {
    membership?.forget(address).catch(() => {});
    dropDrafts(place => place.address === address);
}
