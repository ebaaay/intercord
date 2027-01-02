// One valid example of every request in memberRequests, and requests that differ
// from it in one way. Add an example here for every new rule.
const base = "/v1/communities/retro", member = "m_" + "A".repeat(43);
const file = "att-" + "a".repeat(64), messages = "/v1/channels/general/messages";
const scoped = base + "/channels/general/messages";
const pins = base + "/channels/general/pins";
const polls = base + "/channels/general/polls";
const guild = "/api/v10/guilds/123456789012345678";
const threadMembers = base + "/threads/thread-1/members";
const cursor = "mhc1." + "A".repeat(10) + "E." + "A".repeat(43);
const upload = { channel: "general", nonce: "n", data: "aGVsbG8=", filename: "a.txt", contentType: "text/plain" };

export const communityId = "retro";
export const methods = ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "get"];

// [feature, method, path, body]
export const requests = [
    ["autoMod", "GET", base + "/automod"],
    ["autoMod", "PUT", base + "/automod", { revision: 0, rules: [], request_id: "n" }],
    ["chat", "GET", base + "/channels"],
    ["chat", "GET", base + "/directory"],
    ["chat", "GET", base + "/directory?known=" + "aB3_".repeat(264)],
    ["chat", "GET", base + "/directory?roleIds=true"],
    ["chat", "GET", base + "/directory?known=" + "aB3_".repeat(264) + "&roleIds=true"],
    ["chat", "GET", base + "/directory?threadRights=true"],
    ["chat", "GET", base + "/directory?known=" + "aB3_".repeat(264) + "&roleIds=true&threadRights=true"],
    ["chat", "GET", messages],
    ["chat", "GET", messages + "?limit=50"],
    ["chat", "GET", messages + "?limit=50&attachments=1"],
    ["chat", "POST", messages, { content: "hi", nonce: "n" }],
    ["chat", "POST", messages, { content: "", nonce: "n", attachments: [file] }],
    ["chat", "GET", scoped],
    ["chat", "GET", scoped + "?since=0"],
    ["chat", "GET", scoped + "?cursor=" + cursor],
    ["chat", "GET", scoped + "?cursor=" + cursor + "&since=12.0a"],
    ["chat", "POST", scoped, { content: "hi", nonce: "n" }],
    ["chat", "POST", scoped, { content: "", nonce: "n", attachments: [file], replyTo: "msg-1" }],
    ["chat", "PATCH", scoped + "/msg-1", { content: "hi", nonce: "n" }],
    ["chat", "DELETE", scoped + "/msg-1", { nonce: "n" }],
    ["chat", "GET", scoped + "?with=reactions"],
    ["chat", "GET", scoped + "?cursor=" + cursor + "&since=12.0a&with=reactions"],
    ["chat", "PUT", scoped + "/msg-1/reactions/" + encodeURIComponent("👍") + "/@me"],
    ["chat", "DELETE", scoped + "/msg-1/reactions/" + encodeURIComponent("1️⃣") + "/@me"],
    ["chat", "GET", scoped + "/msg-1/reactions/" + encodeURIComponent("👍")],
    ["chat", "GET", scoped + "/msg-1/reactions/" + encodeURIComponent("👍") + "?after=m_" + "a".repeat(43)],
    ["chat", "DELETE", scoped + "/msg-1/reactions", { nonce: "n" }],
    ["chat", "DELETE", scoped + "/msg-1/reactions/" + encodeURIComponent("👍") + "/m_" + "a".repeat(43), { nonce: "n" }],
    ["chat", "GET", scoped + "?with=reactions,pins"],
    ["chat", "GET", scoped + "?since=12.0a&with=reactions,pins,mentions"],
    ["chat", "GET", scoped + "?with=mentions"],
    ["chat", "GET", scoped + "?with=mentions,polls,stickers,threads"],
    ["chat", "GET", pins + "?with=stickers"],
    ["chat", "GET", pins + "?with=stickers&before=" + encodeURIComponent("2026-12-01T12:00:00.000Z")],
    ["chat", "GET", scoped + "?since=12.0a&with=reactions,pins,mentions,polls"],
    ["chat", "GET", scoped + "?since=12.0a&with=polls,stickers,threads,embeds"],
    ["chat", "PUT", polls + "/msg-1/vote", { answers: [1, 10] }],
    ["chat", "PUT", polls + "/msg-1/vote", { answers: [] }],
    ["chat", "POST", polls + "/msg-1/end"],
    ["chat", "POST", polls, { nonce: "n", question: "Which one?", answers: [{ text: "This", emoji: "👍" }, { text: "That" }], multiple: false, hours: 24 }],
    ["chat", "POST", scoped, { content: "hi", nonce: "n", replyTo: "msg-1", mentionAuthor: false }],
    ["chat", "GET", pins],
    ["chat", "GET", pins + "?before=2026-12-01T12%3A00%3A00.000Z"],
    ["chat", "PUT", pins + "/msg-1"],
    ["chat", "DELETE", pins + "/msg-1"],
    ["attachments", "POST", base + "/attachments", upload],
    ["attachments", "POST", base + "/attachments", { ...upload, scoped: true }],
    ["attachments", "GET", base + "/attachments/" + file],
    ["forum", "GET", base + "/forums/help/threads"],
    ["forum", "GET", base + "/forums/help/threads?tag=bug&sort=latest&limit=50"],
    ["forum", "GET", base + "/threads/thread-1"],
    ["forum", "GET", base + "/threads/thread-1?limit=50"],
    ["forum", "GET", base + "/threads/thread-1?limit=50&cursor=ftc1.AAAAAAAAADI." + "A".repeat(43)],
    ["forum", "POST", base + "/forums/help/threads", { nonce: "n", title: "T", tags: ["bug"], content: "c" }],
    ["forum", "POST", base + "/threads/thread-1/messages", { nonce: "n", content: "c" }],
    ["forum", "PATCH", base + "/threads/thread-1", { nonce: "n", locked: true }],
    ["forum", "POST", base + "/forums/general/threads", { nonce: "n", title: "T", tags: [], content: "c", visibility: "private" }],
    ["forum", "GET", threadMembers],
    ["forum", "GET", threadMembers + "/" + member],
    ["forum", "PUT", threadMembers + "/" + member, { membership: "s".repeat(48), requestId: "r" }],
    ["forum", "DELETE", threadMembers + "/" + member, { membership: "s".repeat(48), requestId: "r" }],
    ["forum", "DELETE", threadMembers + "/@me", { requestId: "r" }],
    ["channels", "GET", base + "/roles"],
    ["channels", "PUT", base + "/channels", { revision: 1, channels: [] }],
    ["search", "POST", base + "/search", { content: "fixture words" }],
    ["readState", "GET", base + "/read-state"],
    ["readState", "GET", base + "/read-state?mentions=true"],
    ["readState", "POST", base + "/read-state", { revision: 0, marks: [] }],
    ["readState", "POST", base + "/read-state", { revision: 0, marks: [], mentions: true }],
    ["invites", "GET", base + "/invites"],
    ["invites", "POST", base + "/invites", { max_age: 3600, max_uses: 1, request_id: "r" }],
    ["invites", "POST", base + "/invites/revoke", { id: "inv-" + "a".repeat(32), request_id: "r" }],
    ["moderation", "GET", base + "/moderation/timeouts"],
    ["moderation", "POST", base + "/moderation/timeouts",
        { target: member, target_generation: 1, duration_seconds: 60, request_id: "r" }],
    ["moderation", "POST", base + "/moderation/timeout-removals", { target: member, target_generation: 1, reason: "x", request_id: "r" }],
    ["moderation", "POST", base + "/moderation/kicks", { target: member, target_generation: 1, request_id: "r" }],
    ["audit", "GET", base + "/audit-log?before=92&actor=" + member + "&action=65535&limit=50"],
    ["moderation", "GET", base + "/bans"],
    ["moderation", "GET", base + "/bans?after=" + member],
    ["moderation", "POST", base + "/bans", { target: member, reason: "x", request_id: "r" }],
    ["moderation", "POST", base + "/bans/removals", { target: member, request_id: "r" }],
    ["channelEditor", "GET", base + "/channel-settings/help"],
    ["channelEditor", "POST", base + "/channel-settings", { name: "Help", type: "text", parent: null, request_id: "r" }],
    ["channelEditor", "PATCH", base + "/channel-settings/help", { changes: {}, request_id: "r" }],
    ["channelEditor", "POST", base + "/channel-settings/help/move", { from: {}, to: {}, request_id: "r" }],
    ["channelEditor", "POST", base + "/channel-settings/help/delete", { name: "Help", request_id: "r" }],
    ["channelEditor", "GET", base + "/channel-permissions/help"],
    ["channelEditor", "PATCH", base + "/channel-permissions/help", { changes: [], request_id: "r" }],
    ["channelEditor", "POST", base + "/channel-permissions/help/sync", { from: [], request_id: "r" }],
    ["settings", "GET", base + "/settings"],
    ["settings", "PUT", base + "/settings", { revision: 1, from: {}, name: "Retro", description: null, direct: true, request_id: "r" }],
    ["expressions", "GET", guild + "/emojis"],
    ["expressions", "POST", guild + "/emojis", { name: "party_frog", image: "data:image/png;base64,AAAA" }],
    ["expressions", "PATCH", guild + "/emojis/18446744073709551615", { name: "frog" }],
    ["expressions", "DELETE", guild + "/emojis/1"],
    ["expressions", "PATCH", guild + "/roles/1", { icon: "data:image/png;base64,AAAA" }],
    ["expressions", "PATCH", guild + "/roles/1", { unicode_emoji: "🛡️" }],
    ["expressions", "PATCH", guild + "/roles/1", { icon: null, unicode_emoji: null }],
    ["expressions", "GET", base + "/emojis/18446744073709551615"],
    ["expressions", "GET", base + "/role-icons/helper/" + "a".repeat(32)],
    ["onboarding", "GET", guild + "/onboarding"],
    ["onboarding", "PUT", guild + "/onboarding", { enabled: true, mode: 0, default_channel_ids: ["1"], intercord_revision: 0, prompts: [{
        id: "3", type: 0, title: "What do you play?", single_select: false, required: true, in_onboarding: true,
        options: [{ id: "4", title: "Arcade", description: "Coin-op", channel_ids: ["2"], emoji_name: "🕹️" }]
    }] }],
    ["onboarding", "GET", guild + "/onboarding-responses"],
    ["onboarding", "PUT", guild + "/onboarding-responses", {
        onboarding_responses: ["4"], added_channel_ids: [], removed_channel_ids: ["1"], show_all_channels: false, revision: 0, onboarding_revision: 1
    }],
    ["expressions", "GET", guild + "/stickers"],
    ["expressions", "POST", guild + "/stickers", { name: "Retro cat", tags: "🐱", file: "AAAA" }],
    ["expressions", "PATCH", guild + "/stickers/18446744073709551615", { name: "Retro cat", tags: "🐱", description: null }],
    ["expressions", "DELETE", guild + "/stickers/1"],
    ["expressions", "PATCH", guild, { banner: "data:image/jpeg;base64,AAAA" }],
    ["expressions", "GET", base + "/stickers/18446744073709551615"],
    ["expressions", "GET", base + "/banner/" + "a".repeat(32)],
    ["expressions", "GET", base + "/card-pictures/general/msg-7/" + "a".repeat(32)],
    ["stage", "PATCH", guild + "/voice-states/@me", { channel_id: "82", request_to_speak_timestamp: "2027-01-02T10:00:00.000Z" }],
    ["stage", "PATCH", guild + "/voice-states/@me", { channel_id: "82", suppress: false }],
    ["stage", "PATCH", guild + "/voice-states/@me", { channel_id: "82", suppress: true }],
    ["stage", "PATCH", guild + "/voice-states/18446744073709551615", { channel_id: "82", suppress: false }],
    ["icon", "PUT", base + "/settings/icon", { from: null, request_id: "r", data: null }],
    ["roles", "GET", base + "/role-settings"],
    ["roles", "POST", base + "/role-settings", { name: "Helper", color: null, hoist: false, permissions: "0", requestId: "r" }],
    ["roles", "PATCH", base + "/role-settings/helper", { from: { hoist: false }, to: { hoist: true }, requestId: "r" }],
    ["roles", "PUT", base + "/role-settings/order", { from: ["one", "two"], to: ["two", "one"], requestId: "r" }],
    ["roles", "PUT", base + "/role-settings/members/m_" + "a".repeat(43), { generation: 1, role: "helper", give: true, requestId: "r" }],
    ["roles", "DELETE", base + "/role-settings/helper", { requestId: "r" }],
    ["ownership", "GET", base + "/ownership"],
    ["ownership", "POST", base + "/ownership/consent", { revision: 1 }],
    ["ownership", "POST", base + "/ownership/transfer", { target: member, target_generation: 1, revision: 1 }]
];

const live = base + "/channels/live";
export const refusedLivePaths = [
    "/v1/communities/other/channels/live", "/v1/communities/other/channels/live?epoch=e&seq=1",
    "/v1/communities/Retro/channels/live", "/v1/communities/retro2/channels/live",
    "/v1/communities/%72etro/channels/live", "/v1/communities/retro%2Fchannels/live", base + "/channels%2Flive",
    base + "/channels/liv%65", live + "%2F..", live + "%3Fepoch=e&seq=1", live + "%00",
    live + "/", live + "/extra", live + "/../../../other/channels/live", base + "/../other/channels/live",
    base + "/x/channels/live", "/x" + live, "/" + live, base + "//channels/live", base + "/./channels/live",
    base + "/channels", base + "/ownership", "/v1/channels/general/live",
    live + "?", live + "?epoch=e", live + "?seq=1", live + "?seq=1&epoch=e", live + "?epoch=e&seq=1&extra=1",
    live + "?epoch=e&seq=-1", live + "?epoch=e&seq=01", live + "?epoch=a/b&seq=1", live + "?epoch=e%26&seq=1",
    live + "?epoch=" + "e".repeat(129) + "&seq=1", live + "#x", live + "\n", live + " ", live + "\\..",
    "https://intercord.test" + live, "@evil.test" + live, "", undefined, null, [live]
];

// The chat client checks the fields of a plain message before it sends one, so
// its rule accepts any object without "replyTo" or "attachments".
const plainMessage = (method, path, body) => method === "POST" && path === messages && !("attachments" in body);

// Reactions, pins and the members of a thread use the same path for adding and taking back.
const toggle = (method, path, body) => (method === "PUT" || method === "DELETE") &&
    (path.startsWith(base + "/channels/") && path.endsWith("/@me") || path === pins + "/msg-1" || path === threadMembers + "/" + member && !!body);

// [label, community ID, method, path, body, allowed]
export function* nearMisses([, method, path, body]) {
    const [plain, query] = path.split("?");
    const withQuery = value => value + (query === undefined ? "" : "?" + query);
    const last = plain.lastIndexOf("/");
    for (const other of methods) if (other !== method) yield ["method " + other, communityId, other, path, body, toggle(other, path, body)];
    for (const [label, changed] of [
        ["extra segment", withQuery(plain + "/extra")],
        ["trailing slash", withQuery(plain + "/")],
        ["encoded slash", withQuery(plain.slice(0, last) + "%2F" + plain.slice(last + 1))],
        ["encoded slash inside a segment", withQuery(plain + "%2fextra")],
        ["double slash", withQuery(plain.slice(0, last) + "/" + plain.slice(last))],
        ["dot segment", withQuery(plain.slice(0, last) + "/." + plain.slice(last))],
        ["parent segment", withQuery(plain + "/../channels")],
        ["leading segment", "/x" + path],
        ["unknown query", path + (query === undefined ? "?" : "&") + "extra=1"],
        ["fragment", path + "#x"],
        ["newline", path + "\n"],
        ["absolute URL", "https://intercord.test" + path],
        ["other API version", path.replace(/\/v1(0?)\//, "/v2$1/")],
        ["not text", { toString: () => path }]
    ]) yield [label, communityId, method, changed, body, false];
    if (path.startsWith(base)) {
        yield ["other community in the path", communityId, method, path.replace("/retro/", "/other/"), body, false];
        yield ["other community", "other", method, path, body, false];
    }
    for (const id of ["", "retro/../retro", "retro%2F", "r".repeat(129), undefined]) {
        yield ["community ID " + id, id, method, path, body, false];
    }
    if (body === undefined) {
        for (const value of [{}, null, "", { extra: true }]) yield ["unexpected body", communityId, method, path, value, false];
        return;
    }
    const loose = plainMessage(method, path, body);
    yield ["extra field", communityId, method, path, { ...body, extra: true }, loose];
    if (loose) yield ["reply field", communityId, method, path, { ...body, replyTo: "m-1" }, false];
    for (const name of Object.keys(body)) {
        if (name === "scoped") continue;
        const { [name]: _removed, ...rest } = body;
        yield ["missing " + name, communityId, method, path, rest, loose || name === "attachments" || name === "mentionAuthor" || name === "mentions" || name === "replyTo" && !("mentionAuthor" in body) || name === "reason" || name === "visibility"];
        yield ["renamed " + name, communityId, method, path, { ...rest, [name + "_"]: body[name] },
            loose || name === "attachments" && path === messages];
    }
    for (const value of [undefined, null, [], "body", [body]]) yield ["body is not an object", communityId, method, path, value, false];
}
