// Answers directory requests as the worker does: a digest for each section and
// only the sections that the caller does not hold.
import { createHash } from "node:crypto";

export const nothing = "A".repeat(16);
export const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export const everyone = { id: "everyone", name: "@everyone", position: 0, color: null, hoist: false };
export const rights = { manageCommunity: false, manageRoles: false, manageChannels: false, editChannels: false, managePermissions: false, moderate: false, kick: false };
export const text = (id, categoryId = null) =>
    ({ id, name: id, type: "text", categoryId, topic: null, slowmode: 0, canSend: true });

export function directoryHost({ scope = "", pageSize = 64 } = {}) {
    const digest = (name, content) => createHash("sha256").update(JSON.stringify([scope, name, content])).digest("base64url").slice(0, 16);
    const host = {
        head: { owner: undefined, can: rights, roles: [everyone], channels: [text("general")] },
        latest: {},
        members: [],
        answer(known = nothing.repeat(66)) {
            const groups = Array.from(alphabet, letter => host.members.filter(member => member.id[2] === letter));
            const digests = [
                digest("head", host.head), digest("latest", host.latest),
                ...groups.map((group, index) => group.length ? digest("members." + index, group) : nothing)
            ];
            if (digests.join("") === known) return { version: 1, unchanged: true };
            const differs = section => digests[section] !== known.slice(section * 16, section * 16 + 16);
            return structuredClone({
                version: 1, digests: digests.join(""),
                ...differs(0) && { head: host.head }, ...differs(1) && { latest: host.latest },
                buckets: groups.flatMap((members, index) => members.length && differs(index + 2) ? [{ index, members }] : []).slice(0, pageSize)
            });
        }
    };
    return host;
}
