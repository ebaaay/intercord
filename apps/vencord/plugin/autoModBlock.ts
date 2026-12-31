import { textProblem } from "./protocol.ts";
import { record } from "./validation.ts";

export class AutoModBlock extends Error {}

export function parseAutoModBlock(status: number | undefined, doc: unknown) {
    if (status !== 422 || !record(doc) || doc.code !== "automod" || doc.error !== "Unprocessable Entity" ||
        Object.keys(doc).some(key => key !== "error" && key !== "code" && key !== "message")) return undefined;
    const message = typeof doc.message === "string" && !textProblem(doc.message, 150) ? doc.message : undefined;
    return new AutoModBlock(message ?? "AutoMod blocked your message. Edit it and try again.");
}

export function autoModTextWrite(method: string | undefined, path: string | null | undefined) {
    const channel = "[A-Za-z0-9_-]+";
    const base = "/v1/communities/" + channel;
    return !!path && (method === "POST" && new RegExp(
        `^(?:${base}/(?:channels/${channel}/(?:messages|polls)|forums/${channel}/threads|threads/${channel}/messages)|/v1/channels/${channel}/messages)$`
    ).test(path) || method === "PATCH" && new RegExp(`^${base}/channels/${channel}/messages/msg-[0-9]+$`).test(path));
}
