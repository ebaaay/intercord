import assert from "node:assert/strict";
import test from "node:test";

import { createRuntime } from "./componentRuntime.mjs";

const ada = { id: "ada", name: "Ada", role: "Staff", color: "#0A0A0A" };
const guest = { id: "guest", name: "Guest", role: "Guest", color: "#C0C5CE" };
const post = member => ({ id: member.id + "-1", authorId: member.id, content: "Hi", createdAt: "2026-01-01T10:00:00.000Z" });
const settings = (roleStyle, desaturateUserColors = false) => ({ AccessibilityStore: { roleStyle, desaturateUserColors } });

test("a role color follows Discord's own settings, and the hosts' gray means no color", () => {
    const { nameColor } = createRuntime().load("nameColor.ts", "nameColor", {});
    const plain = (...args) => ({ ...nameColor(...args) });
    for (const color of ["#C0C5CE", "#c0c5ce", "", undefined]) for (const style of ["username", "dot", "hidden"]) assert.deepEqual(plain(color, style, true), {});
    assert.deepEqual(plain("#0A0A0A", "username", false), { text: "#0A0A0A" });
    assert.deepEqual(plain("#0A0A0A", "dot", false), { dot: "#0A0A0A" });
    assert.deepEqual(plain("#0A0A0A", "hidden", false), {});
    assert.match(plain("#0A0A0A", "username", true).text, /^hsl\(from #0A0A0A .*--saturation-factor/);
});

function row(member, parentMember, overrides) {
    const ui = createRuntime();
    const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
        getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }), findComponentByCodeLazy: () => () => null,
        findByCodeLazy: () => () => ({ id: "1" }), ChatMessage: ({ intercord }) => intercord.reply, IconUtils: { getDefaultAvatarURL: () => "" },
        Popout: () => null, ...overrides
    });
    ui.render(DiscordMessage, {
        ids: { message: () => "1", member: () => "2" }, channel: {}, find() {}, groupId: "1", member, parentMember,
        message: { ...post(member), replyTo: "parent" }, parent: parentMember && post(parentMember)
    });
    return ui.all(({ props }) => props.style?.["--ic-author"])
        .map(({ props: { style } }) => [style["--ic-author"], style["--ic-author-mark"] === "none" ? null : style["--ic-author-dot"]]);
}

test("a name without a color uses the theme's text color, also inside a colored message", () => {
    const theme = "var(--text-strong)";
    assert.deepEqual(row(ada, guest), [["#0A0A0A", null], [theme, null]]);
    assert.deepEqual(row(guest, ada), [[theme, null], ["#0A0A0A", null]]);
    assert.deepEqual(row(ada, guest, settings("dot")), [[theme, "#0A0A0A"], [theme, null]]);
    assert.deepEqual(row(guest, ada, settings("dot")), [[theme, null], [theme, "#0A0A0A"]]);
    assert.deepEqual(row(ada, guest, settings("hidden")), [[theme, null], [theme, null]]);
    // The author has left and the host sent nothing about them.
    assert.deepEqual(row({ ...guest, color: undefined }), [[theme, null]]);
});

test("the member list, the popout and the reply bar follow the same settings", () => {
    for (const [style, text, dots] of [["username", "#0A0A0A", 0], ["dot", undefined, 1], ["hidden", undefined, 0]]) {
        const ui = createRuntime();
        const list = ui.load("MemberList.tsx", "MemberList", {
            MemberList: undefined, findByCodeLazy: () => () => 0, findComponentByCodeLazy: () => ({ name }) => name, MemberRoles: () => null, MemberAvatar: () => null,
            Popout: ({ children }) => children[0]({}, { isShown: false }), ...settings(style)
        });
        list.bindMemberList(function () { return [0, 1].map(section => this.renderRow({ section, row: 0, rowIndex: section })); });
        ui.render(list.MemberList, { ids: {}, channel: {}, find() {}, people: [ada, guest] });
        assert.deepEqual(ui.all(({ type }) => type === "bdi").map(({ props }) => props.style.color), [text, undefined]);
        assert.deepEqual(ui.all(({ props }) => props.className === "ic-role-dot").map(({ props }) => props.style.background), Array(dots).fill("#0A0A0A"));

        const popout = createRuntime();
        const { MemberRoles } = popout.load("MemberRoles.tsx", "MemberRoles", { MemberRoles: undefined, Dialog: "dialog", Heading: "h3", ErrorBoundary: "div", ...settings(style) });
        popout.render(MemberRoles, { ids: { guild: "1", role: id => id }, member: ada, find() {} });
        assert.equal(popout.all(({ type }) => type === "h3")[0].props.style.color, text);

        const bar = createRuntime();
        const { Composer } = bar.load("Composer.tsx", "Composer", { ReplyBar: "bar", ...settings(style) });
        bar.render(Composer, {
            room: { channel: { id: "general", name: "general", type: "text", canSend: true }, server: { members: [ada], canSend: true } },
            people: [ada], draft: { text: "", reply: post(ada) }, update() {}, send() {}, sent() {}
        });
        assert.equal(bar.all(({ type }) => type === "bar")[0].props.color, text);
    }
});
