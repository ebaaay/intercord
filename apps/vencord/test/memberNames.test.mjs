import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

import { createRuntime, modules } from "./componentRuntime.mjs";
import { directoryHost, everyone } from "./memberDirectoryHost.mjs";

const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { readMemberDirectory } = await import("../plugin/memberDirectory.ts");
const { forumMemberName, memberLabels } = await import("../plugin/memberProfile.ts");
hooks.deregister();

const id = letter => "m_" + letter.repeat(43);
const picture = "0123456789abcdef0123456789abcdef";
const account = "175928847299117063";

// What each of these profiles is called, in a community with these roles.
function labels(profiles, roles = []) {
    const people = profiles.map((profile, index) => ({ id: id("abcdefgh"[index]), profile }));
    return [...memberLabels(people, roles).values()];
}
const neutral = letter => "Member " + letter.repeat(8);

test("the display name is shown, else the user name, else the neutral label", () => {
    assert.deepEqual(labels([{ global_name: "Ann", username: "ann.smith" }, { username: "bo" }, {}, undefined, { global_name: "🙂" }]),
        ["Ann", "bo", neutral("c"), neutral("d"), "🙂"]);
});

test("a name that somebody else goes by gets the user name beside it", () => {
    assert.deepEqual(labels([{ global_name: "Ann", username: "ann1" }, { global_name: "A n-n", username: "ann2" }]),
        ["Ann (ann1)", "A n-n (ann2)"]);
    // Somebody else's user name. Nobody keeps the plain name, or the copy could be the one that does.
    for (const copy of ["Alice", "ＡＬＩＣＥ", "a.l.i.c.e", "Al\u200dice ✨"]) {
        assert.deepEqual(labels([{ username: "alice" }, { global_name: copy, username: "mallory" }]),
            ["alice (alice)", `${copy} (mallory)`], copy);
    }
    for (const username of ["ann__", "ann"]) {
        assert.deepEqual(labels([{ global_name: "Ann", username: "ann.smith" }, { global_name: "Ann", username }]),
            ["Ann (ann.smith)", `Ann (${username})`], username);
    }
    // Nothing but symbols, and one that shows nothing.
    for (const unseen of ["\u200b", "\ufff9", "\u2800", " ", "\u{e0061}"]) {
        assert.deepEqual(labels([{ global_name: "🌸", username: "ann1" }, { global_name: "🌸" + unseen, username: "ann2" }]),
            ["🌸 (ann1)", `🌸${unseen.replace(/[ \u2800]/, "")} (ann2)`]);
    }
    // Only a community that invents people gives two the same user name.
    assert.deepEqual(labels([{ username: "alice" }, { username: "alice" }]), ["alice (aaaaaaaa)", "alice (bbbbbbbb)"]);
});

test("wide gaps in a name become one space", () => {
    assert.deepEqual(labels([{ global_name: "Ann" + "\u3000".repeat(20) + "B", username: "ann1" }]), ["Ann B"]);
});

test("a name that copies another member's whole label stays apart", () => {
    const anns = [{ global_name: "Ann", username: "ann1" }, { global_name: "Ann", username: "ann2" }];
    for (const copy of ["Ann (ann1)", "Ann （ann1）", "Ann [ann1]", "Ann (ann1)\u200b", "Ann (ann1)\u2800", "Ann (ann1).", "Ann (ann1)☆"]) {
        assert.deepEqual(labels([...anns, { global_name: copy, username: "mallory" }]),
            ["Ann (ann1)", "Ann (ann2)", `${copy.replace("\u2800", "")} (mallory)`], copy);
        assert.equal(labels([...anns, { global_name: copy }])[2], `${copy.replace("\u2800", "")} (cccccccc)`, copy);
    }
    assert.deepEqual(labels([{ global_name: "Ann :)", username: "ann1" }]), ["Ann :)"]);
});

test("a name that sounds like a rank, a mention or the neutral label is not used", () => {
    for (const name of ["Admin", "A D M I N", "⭐Moderator⭐", "owner", "everyone", "@here", "System", "Retro Judge",
        "retro-judge!", "Member aaaaaaaa", "Mem\u200bber 12345678", "Member aaaaaaaa\u2800", "Member\u2800aaaaaaaa.", "օwner", "Ꭺnn", "О\u200awner", "О\u2009wner", "ꓳwner", "\ufff9", "\u0600", "Аdmin", "Juliа", "Unknown member"]) {
        assert.deepEqual(labels([{ global_name: name, username: "mallory" }], ["@everyone", "Retro Judge"]), ["mallory"], name);
        assert.deepEqual(labels([{ global_name: name }], ["Retro Judge"]), [neutral("a")], name);
    }
    for (const username of ["admin", "retrojudge"]) {
        assert.deepEqual(labels([{ global_name: "Admin", username }], ["Retro Judge"]), [neutral("a")], username);
    }
    // Other alphabets are fine, also beside Latin words.
    for (const name of ["Анна", "Ελένη", "Ann Анна", "Member of the band", "DJアン", "Ann愛"]) assert.deepEqual(labels([{ global_name: name }]), [name]);
});

test("a directory's role names are not used for a member either", async () => {
    const host = directoryHost();
    host.members = [{ id: id("a"), roleIds: [], global_name: "Retro Judge", username: "mallory" }];
    host.head.owner = id("a");
    host.head.roles = [{ ...everyone, id: "judge", name: "Retro Judge", position: 1 }, everyone];
    const { directory } = await readMemberDirectory(undefined,
        query => host.answer(query ? query.slice("?known=".length) : undefined));
    assert.equal(directory.members[0].name, "mallory");
});

test("a directory's names reach the member, and a field that does not fit is dropped alone", async () => {
    const host = directoryHost();
    const person = (letter, more) => ({ id: id(letter), roleIds: [], ...more });
    host.members = [
        person("a", { discordId: account, global_name: "Ann", username: "ann", avatar: picture }),
        person("b", { discordId: "2", global_name: "Bad\u202ename", username: "Bad Name", avatar: "https://elsewhere.test/a.png" }),
        person("c", { global_name: 5, username: "cee", avatar: "../" + picture.slice(3), email: "c@example.test" }),
        person("d", { global_name: "x".repeat(33), username: "dee" }),
        person("e", { global_name: "\u2800", username: "eve" })
    ];
    host.head.owner = id("a");
    host.head.roles = [everyone];
    const { directory } = await readMemberDirectory(undefined,
        query => host.answer(query ? query.slice("?known=".length) : undefined));
    assert.deepEqual(directory.members.map(({ name, profile }) => [name, profile]), [
        ["Ann", { username: "ann", global_name: "Ann", avatar: picture }],
        [neutral("b"), undefined],
        ["cee", { username: "cee" }],
        ["dee", { username: "dee" }],
        ["eve", { username: "eve" }]
    ]);
});

const pictures = runtime => runtime.load("DiscordMessage.tsx", "MemberAvatar, messageStyle", {
    Avatar: "avatar", getUserSettingLazy: () => ({}),
    IconUtils: { getDefaultAvatarURL: (userId, discriminator) => `default:${userId}:${discriminator}` }
});

function avatarOf(member) {
    const runtime = createRuntime();
    const { MemberAvatar } = pictures(runtime);
    runtime.render(MemberAvatar, { member, size: 40 });
    return runtime.all(node => node.type === "avatar")[0].props.src;
}

test("a picture comes from Discord's own server, else Discord's default one", () => {
    const member = { id: id("a"), name: "Ann", discordId: account };
    assert.equal(avatarOf({ ...member, profile: { avatar: picture } }),
        `https://cdn.discordapp.com/avatars/${account}/${picture}.png?size=80`);
    assert.equal(avatarOf({ ...member, profile: { avatar: "a_" + picture } }),
        `https://cdn.discordapp.com/avatars/${account}/a_${picture}.png?size=80`);
    assert.equal(avatarOf({ ...member, profile: { global_name: "Ann" } }), `default:${account}:0`);
    assert.equal(avatarOf(member), `default:${account}:0`);
    // A picture without an account is nobody's.
    assert.match(avatarOf({ id: id("a"), name: "Ann", profile: { avatar: picture } }), /^default:\d+:0$/);
});

test("a pin preview only uses a picture the document has loaded", () => {
    const member = { id: id("a"), name: "Ann", discordId: account, profile: { avatar: picture } };
    const src = avatarOf(member);
    for (const loaded of [false, true]) {
        const runtime = createRuntime();
        const receipts = new Set(loaded ? [src] : []);
        const { MemberAvatar } = pictures(runtime);
        runtime.render(MemberAvatar, { member, size: 32, cached: url => receipts.has(url) });
        assert.equal(runtime.all(node => node.type === "avatar")[0]?.props.src, loaded ? src : undefined);
    }
});

function popout(member) {
    const runtime = createRuntime();
    const { MemberRoles } = runtime.load("MemberRoles.tsx", "MemberRoles", {
        Dialog: "dialog", Heading: "h3", ErrorBoundary: "div", findComponentByCodeLazy: () => "roles",
        useCanModerate: () => false, canChangeOwnership: () => false, ColoredName: ({ member }) => member.name
    });
    runtime.render(MemberRoles, { ids: { guild: "1", role: value => value }, member, find() {} });
    return runtime.text();
}

test("a member's details give the names and the account, and say that only the community vouches", () => {
    const member = { id: id("a"), name: "ann.smith", discordId: account, role: "Members", roles: [], color: "" };
    const shown = popout({ ...member, profile: { global_name: "Admin", username: "ann.smith" } });
    for (const line of ["Display name: Admin", "User name: @ann.smith", "Discord ID " + account,
        "This community says so. Nobody has checked that."]) assert.ok(shown.includes(line), line);
    assert.doesNotMatch(popout(member), /Nobody has checked|Discord ID/);
});

test("the message box calls a member what the member list does", () => {
    const runtime = createRuntime();
    const { Composer } = runtime.load("Composer.tsx", "Composer");
    const room = {
        channel: { id: "general", name: "general", type: "text", canSend: true }, server: { origin: "https://a.example", members: [], canSend: true },
        session: { memberId: id("a") }
    };
    const box = people => {
        runtime.render(Composer, { room, people, draft: { text: "", plain: true }, update() {}, send() {}, sent() {} });
        return runtime.all(node => node.type === "textarea")[0].props["aria-label"];
    };
    assert.equal(box([{ id: id("b"), name: "Bo" }, { id: id("a"), name: "Ann" }]), "Message #general as Ann");
    // Not listed yet.
    assert.equal(box([]), "Message #general as " + neutral("a"));
});

test("a message and a quoted one show their author's picture", () => {
    const style = pictures(createRuntime()).messageStyle({ authorId: id("a") }, { discordId: account, profile: { avatar: picture } });
    assert.equal(style["--ic-avatar"], `url("https://cdn.discordapp.com/avatars/${account}/${picture}.png?size=80")`);
});

test("handing over ownership names the account beside a claimed name", () => {
    const shown = target => {
        const runtime = createRuntime();
        const { OwnershipDialog } = runtime.load("Ownership.tsx", "OwnershipDialog", {
            Modal: ({ children }) => children, pressGuard: () => ({ stop() {}, ready: () => true })
        });
        const offer = { source: { session: {}, current: () => ({ name: "Retro" }), ended: () => false }, agreed: { current: -1 } };
        runtime.render(OwnershipDialog, { modal: {}, offer, target, kind: "transfer", onLeave() {} });
        return runtime.text();
    };
    const target = { id: id("a"), name: "Ann", discordId: account };
    assert.match(shown({ ...target, profile: { global_name: "Ann" } }), new RegExp("Discord account " + account + ". Nobody has checked that"));
    assert.doesNotMatch(shown(target), /Discord account/);
});

test("somebody who is not listed keeps the neutral label", () => {
    const members = [{ id: id("a"), name: "Ann" }];
    assert.equal(forumMemberName(members, id("a")), "Ann");
    assert.equal(forumMemberName(members, id("b")), neutral("b"));
});

test("a new message is read out with its author's name, also after they left", () => {
    const say = letter => {
        const messages = [{ id: "msg-1", authorId: id("c"), content: "Old" }, { id: "msg-2", authorId: id(letter), content: "Hello" }];
        const ui = createRuntime(), view = ui.load("Announcements.tsx", "").Announcements;
        const people = [{ id: id("a"), name: "Ann" }];
        ui.render(view, { messages: messages.slice(0, 1), people, own: id("c") });
        ui.render(view, { messages, people, own: id("c") });
        return ui.text();
    };
    assert.equal(say("a"), "Ann: Hello");
    assert.equal(say("b"), neutral("b") + ": Hello");
    const { mentionNames } = modules["./mentions"], people = [{ id: id("a"), name: "Ann", discordId: "11" }];
    const ui = createRuntime(), view = ui.load("Announcements.tsx", "").Announcements;
    const props = { people, own: id("c"), names: mentionNames({ members: people }) };
    ui.render(view, { ...props, messages: [] });
    ui.render(view, { ...props, messages: [{ id: "msg-1", authorId: id("a"), content: "Ask <@11>" }] });
    assert.equal(ui.text(), "Ann: Ask @Ann", "a mention is read out as its name");
});
