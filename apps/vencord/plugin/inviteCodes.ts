// An invite is copied as "games.example/retro#CODE". The part after "#" stays on
// this device until its owner joins: it is split off before the address is saved,
// looked up or shown, and it is never stored.
export function validInviteCode(value: unknown): value is string {
    // 32 bytes in canonical base64url.
    return typeof value === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

export function inviteText(address: string, code: string) {
    return address + "#" + code;
}

// `code` is undefined without a "#", and null if what follows is no code.
export function splitInvite(input: string): { address: string; code?: string | null; } {
    const at = input.indexOf("#");
    if (at < 0) return { address: input };
    const code = input.slice(at + 1).trim();
    return { address: input.slice(0, at), code: validInviteCode(code) ? code : null };
}

// Codes that were pasted with an address, until the join that uses them.
const waiting = new Map<string, string>();

export function rememberInvite(address: string, code: string) {
    waiting.delete(address);
    waiting.set(address, code);
    if (waiting.size > 32) waiting.delete(waiting.keys().next().value!);
}

export function waitingInvite(address: string) {
    return waiting.get(address);
}

export function forgetInvite(address: string) {
    waiting.delete(address);
}

// A code belongs to the Discord account that was in use when it was pasted.
let owner: string | undefined;

export function keepInvitesOf(accountId?: string) {
    if (owner !== undefined && owner !== accountId) waiting.clear();
    owner = accountId;
}

// Whether a text holds "#" and a code, as in a copied invite.
export function hasInvite(text: string) {
    return /#[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048](?![A-Za-z0-9_-])/.test(text);
}
