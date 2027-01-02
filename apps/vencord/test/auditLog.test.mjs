import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";

const id = letter => "m_" + letter.repeat(43);
const owner = id("A"), bob = id("B"), left = id("C"), plain = id("D");
const names = { [owner]: "Ann", [bob]: "Bob", [plain]: "Dan" };
const server = {
    name: "Retro Games", ownerId: owner, can: { viewAuditLog: true }, auditLog: { version: 1 },
    roles: [{ id: "mods", name: "Mods", position: 1 }, { id: "everyone", name: "@everyone", position: 0 }], categories: [{ id: "top", name: "Top" }],
    channels: [{ id: "general", name: "general", type: "text" }, { id: "talk", name: "Talk", type: "voice" }],
    members: [owner, bob, plain].map(member => ({ id: member, name: names[member], roleIds: member === bob ? ["mods"] : [], generation: 1 }))
};
// The number of a time, as the host makes it.
const at = (n, low = 0) => String((BigInt(1_800_000_000_000 - 1_420_070_400_000 + n * 1000) << 22n) + BigInt(low));
const entry = (n, more = {}) => ({ id: at(n), action: 20, userId: owner, targetId: bob, changes: [], cut: false, ...more });
const change = (key, old, now, more = {}) => ({ key, ...old !== undefined && { old }, ...now !== undefined && { new: now }, ...more });

async function open(answer, { i18n, onRevoked } = {}) {
    let distance = 10;
    const calls = [];
    const ui = createRuntime({
        commit: (_, all) => { for (const { props } of all(({ props }) => props.ref && typeof props.ref === "object")) props.ref.current ??= { focus() {}, getDistanceFromBottom: () => distance }; }
    });
    const { AuditLogPage } = ui.load("AuditLogPage.tsx", "", { i18n, Select: "select", ScrollerAuto: "scroller", MemberAvatar: "actor-avatar" });
    const session = { async auditLog(query) { calls.push({ ...query }); return answer(query); } };
    const guard = { report() {}, release() {}, held: 0 };
    const show = (server, access = {}) => {
        ui.render(AuditLogPage, { session, server, guard: { ...guard, ...access }, onRevoked });
        return ui.settle();
    };
    await show(server);
    assert.equal(ui.all(({ type }) => type === "scroller").length, 1);
    const heads = () => ui.all(({ props }) => props.className === "ic-audit-head");
    return {
        ui, calls, show, heads,
        scroll: async (fromBottom = 10) => { distance = fromBottom; ui.all(({ type }) => type === "scroller")[0].props.onScroll(); await ui.settle(); },
        said: () => heads().map(head => ui.text(ui.all(({ type }) => type === "span", head).find(({ props }) => !props.className))),
        async lines(n = 0) {
            heads()[n].props.onClick();
            await ui.settle();
            const found = ui.all(({ type }) => type === "ol").filter(({ props }) => props.className === "ic-audit-changes").map(list => list.children.flat().map(line => ui.text(line)));
            heads()[n].props.onClick();
            await ui.settle();
            return found[0];
        },
        select: async (name, value) => { ui.find(name).props.select(value); await ui.settle(); }
    };
}
const one = async (item, options) => open(() => ({ entries: [item], next: null }), options);

test("each action has its own sentence with names, and an unknown one is no error", async () => {
    const said = [
        [{ action: 1, targetId: null }, "Ann made changes to Retro Games"],
        [{ action: 10, targetId: "general", changes: [change("type", undefined, "forum")] }, "Ann created a forum channel #general"],
        [{ action: 10, targetId: "talk", changes: [change("type", undefined, "stage")] }, "Ann created a stage channel Talk"],
        [{ action: 10, targetId: "talk", changes: [change("type", undefined, "constructor")] }, "Ann created a text channel Talk"],
        [{ action: 12, targetId: "gone", changes: [change("name", "old-news")] }, "Ann removed old-news"],
        [{ action: 14, targetId: "top" }, "Ann updated channel overrides for Top"],
        [{ action: 20 }, "Ann kicked Bob"],
        // Someone who left is shown by their key.
        [{ action: 22, targetId: left }, "Ann banned Member CCCCCCCC"],
        [{ action: 23, userId: left }, "Member CCCCCCCC removed the ban for Bob"],
        [{ action: 32, targetId: "gone", changes: [change("name", "Helper")] }, "Ann deleted the role Helper"],
        [{ action: 33, targetId: null }, "Ann changed the order of the roles"],
        [{ action: 11, targetId: null }, "Ann changed channels"],
        [{ action: 31, targetId: null }, "Ann changed roles"],
        [{ action: 72, channelId: "general" }, "Ann deleted a message by Bob in #general"],
        [{ action: 111, targetId: "thread-5", channelId: "help" }, "Ann made changes to the thread thread-5"],
        [{ action: 140, targetId: "rule", changes: [change("name", undefined, "Words")] }, "Ann created the AutoMod rule Words"],
        [{ action: 141, targetId: "rule" }, "Ann updated the AutoMod rule rule"],
        [{ action: 142, targetId: "rule", changes: [change("name", "Words")] }, "Ann deleted the AutoMod rule Words"],
        [{ action: 143, userId: null, channelId: "general" }, "AutoMod blocked a message from Bob in #general"],
        [{ action: 4711, targetId: "x", userId: null }, "The server: action 4711 on x"]
    ];
    const page = await open(() => ({ entries: said.map(([more], n) => entry(100 - n, more)), next: null }));
    assert.deepEqual(page.said(), said.map(([, text]) => text));
    const [time] = page.ui.all(({ type }) => type === "time");
    assert.equal(time.props.dateTime, new Date(1_800_000_100_000).toISOString());
    // Without a detail there is nothing to unfold.
    assert.equal(page.heads()[5].type, "div");
});

test("changes unfold as lines, and an unknown key is shown plainly", async () => {
    const until = "2027-01-15T08:00:00Z";
    for (const [more, expected] of [
        [{ reason: "<b>Spam</b> {user}" }, ["With reason <b>Spam</b> {user}"]],
        [{ action: 24, changes: [change("communication_disabled_until", until)] }, ["Removed timeout"]],
        [{ action: 25, changes: [change("$add", undefined, "Mods", { aboutId: "mods" })] }, ["Added the role Mods"]],
        [{ action: 31, targetId: "mods", changes: [change("name", "Mod", "Mods"), change("hoist", false, true), change("permissions", "3", "2050")] },
            ["Changed the name from Mod to Mods", "Hoisted", "Granted: Send Messages", "Denied: Create Invite"]],
        [{ action: 31, targetId: "mods", changes: [change("permissions", "0", String(1n << 43n | 1n << 30n))] }, ["Granted: Manage Expressions, Create Expressions"]],
        [{ action: 14, targetId: "general", changes: [change("allow", "1024", "0", { aboutId: "mods" }), change("deny", "0", "2048", { aboutId: "mods" })] },
            ["Denied for Mods: Send Messages", "Reset for Mods: View Channels"]],
        [{ action: 11, targetId: null, changes: [change("topic", "Old", undefined, { targetId: "general" }), change("parent_id", undefined, "top", { targetId: "gone" })] },
            ["#general: Cleared the topic", "gone: Added to category Top"]],
        [{ action: 40, targetId: "i-1", changes: [change("max_age", undefined, 7200), change("max_uses", undefined, 5)] },
            ["Which expires after 2 hours", "Which expires after 5 uses"]],
        [{ action: 1, targetId: null, changes: [change("owner_id", owner, bob), change("direct", true, false)] }, ["Passed ownership to Bob", "People need an invite to join"]],
        [{ action: 111, targetId: "thread-5", changes: [change("locked", false, true)] }, ["Locked the thread, restricting it to only be opened by moderators"]],
        [{ action: 4711, changes: [change("glow", 1, 2), change("toString", undefined, true), change("__proto__", "a")], cut: true },
            ["Changed glow from 1 to 2", "toString: Yes", "__proto__ was a", "More changed than fits here."]]
    ]) assert.deepEqual(await (await one(entry(1, more))).lines(), expected, JSON.stringify(more));
    assert.match((await (await one(entry(1, { action: 24, changes: [change("communication_disabled_until", undefined, until)] }))).lines())[0], /^Set timeout for user until .*2027/);
});

test("Discord's own words are used, with the names as values", async () => {
    const i18n = { t: { B5hDZX: "kick", SPWLyT: "log" }, intl: { string: key => key === "log" ? "Audit-Log" : "", format: (key, { user, target, userHook }) => [userHook(user, "u"), " hat ", target, " gekickt"] } };
    const page = await one(entry(1), { i18n });
    assert.deepEqual(page.said(), ["Ann hat Bob gekickt"]);
    assert.match(page.ui.text(), /^.*Audit-Log/);
});

test("scrolling loads older entries until the end, and a filter starts over", async () => {
    const page = await open(({ before, action }) => action ? { entries: [], next: null }
        : before ? { entries: [entry(1)], next: null } : { entries: [entry(3), entry(2, { userId: left })], next: at(2) });
    assert.equal(page.heads().length, 2);
    await page.scroll(201);
    assert.deepEqual(page.calls, [{}]);
    await page.scroll();
    assert.deepEqual([page.heads().length, page.calls], [3, [{}, { before: at(2) }]]);
    await page.scroll();
    assert.equal(page.calls.length, 2);
    assert.equal(page.ui.button("Load More"), undefined);
    assert.deepEqual([...page.ui.find("Filter by User").props.options].map(({ label }) => label), ["All Users", "Ann", "Bob", "Dan", "Member CCCCCCCC"]);
    await page.select("Filter by Action", 20);
    assert.deepEqual(page.calls.at(-1), { action: 20 });
    assert.match(page.ui.text(), /No matching entries/);
    await page.select("Filter by Action", 0);
    await page.select("Filter by User", left);
    assert.deepEqual(page.calls.at(-1), { actor: left });
});

test("a filter waits for the current read and drops its answer", async () => {
    const slow = Promise.withResolvers();
    const page = await open(({ action }) => action === 22 ? slow.promise : { entries: [entry(action ? 5 : 9)], next: null });
    await page.select("Filter by Action", 22);
    await page.select("Filter by Action", 20);
    assert.deepEqual(page.calls, [{}, { action: 22 }]);
    assert.equal(page.heads().length, 0);
    slow.resolve({ entries: [entry(7), entry(6)], next: null });
    await page.ui.settle();
    assert.deepEqual(page.calls, [{}, { action: 22 }, { action: 20 }]);
    assert.equal(page.heads().length, 1);
});

test("a new entry appears when the community changes, without a gap and not for a message", async () => {
    let newest = { entries: [entry(2), entry(1)], next: at(1) };
    const page = await open(() => newest);
    await page.show({ ...server, channels: server.channels.map(channel => ({ ...channel, latestMessageId: "msg-9" })) });
    assert.equal(page.calls.length, 1);
    newest = { entries: [entry(3, { targetId: left }), entry(2)], next: at(2) };
    await page.show({ ...server, members: server.members.slice(0, 2) });
    assert.deepEqual(page.said(), ["Ann kicked Member CCCCCCCC", "Ann kicked Bob", "Ann kicked Bob"]);
    // More happened than one page holds: start again instead of hiding some.
    newest = { entries: [entry(90), entry(89), entry(88), entry(87)], next: at(87) };
    await page.show(server);
    assert.equal(page.heads().length, 4);
});

test("a lost right empties the page, and a failure can be tried again", async () => {
    let answer = { entries: [entry(1)], next: null };
    let revoked = 0;
    const page = await open(() => answer, { onRevoked: () => revoked++ });
    answer = undefined;
    await page.show({ ...server, members: [] });
    assert.equal(page.heads().length, 0);
    assert.match(page.ui.text(), /no longer see the audit log/);
    assert.equal(revoked, 1);
    assert.doesNotMatch(page.ui.text(), /No matching entries/);

    let offline = true;
    const other = await open(() => { if (offline) throw new Error("offline"); return { entries: [entry(1)], next: null }; });
    assert.match(other.ui.text(), /Couldn’t load/);
    offline = false;
    other.ui.button("Try again").props.onClick();
    await other.ui.settle();
    assert.equal(other.heads().length, 1);
    assert.equal(other.ui.button("Try again"), undefined);
});

test("a 429 blocks the Refresh, retry and automatic reads during the wait", async () => {
    const { RateLimitedResponse } = modules["./rateLimit"];
    const page = await open(() => { throw new RateLimitedResponse({ retryAfterMs: 60_000, slowmode: false }); });
    assert.ok(page.ui.button("Refresh").props.disabled);
    assert.ok(page.ui.button("Try again").props["aria-disabled"]);
    await page.select("Filter by Action", 20);
    await page.show({ ...server, members: [] });
    assert.equal(page.calls.length, 1);
});

test("a successful older read spends its cursor across a join and kick", async () => {
    const page = await open(({ before }) => before ? { entries: [entry(2), entry(1)], next: null } :
        { entries: [entry(4), entry(3)], next: at(3) });
    await page.scroll();
    await page.show({ ...server, members: [...server.members, { id: left, name: "Newcomer", generation: 1 }] });
    await page.show(server);
    assert.deepEqual(page.calls, [{}, { before: at(3) }, {}, {}]);
    assert.equal(page.heads().length, 4);
});

test("retry keeps the older cursor and the focused control survives loading and the last page", async () => {
    let fail = true;
    const older = Promise.withResolvers();
    const page = await open(({ before }) => {
        if (before && fail) throw new Error("offline");
        return before ? older.promise : { entries: [entry(2)], next: at(2) };
    });
    const more = page.ui.button("Load More");
    more.props.onFocus();
    more.props.onClick();
    await page.ui.settle();
    const retry = page.ui.button("Try again");
    retry.props.onFocus();
    fail = false;
    retry.props.onClick();
    await page.ui.settle();
    assert.deepEqual(page.calls, [{}, { before: at(2) }, { before: at(2) }]);
    assert.equal(page.ui.button("Loading…").props["aria-disabled"], true);
    older.resolve({ entries: [entry(1)], next: null });
    await page.ui.settle();
    assert.equal(page.heads().length, 2);
    const end = page.ui.button("No more entries");
    assert.equal(end.props["aria-disabled"], true);
    end.props.onBlur();
    await page.ui.settle();
    assert.equal(page.ui.button("No more entries"), undefined);
});

test("roles cause a refresh and an ended or revoked visit hides the log", async () => {
    const page = await open(() => ({ entries: [entry(2), entry(1, { userId: left })], next: null }));
    assert.deepEqual(page.ui.all(({ type }) => type === "actor-avatar").map(({ props }) => props.member.id), [owner]);
    await page.show({ ...server, roles: [] });
    assert.equal(page.calls.length, 2);
    for (const flag of ["ended", "revoked"]) {
        await page.show(server, { [flag]: true });
        assert.equal(page.heads().length, 0);
    }
    assert.equal(page.calls.length, 2);
});
