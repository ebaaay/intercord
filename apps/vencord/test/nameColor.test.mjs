import assert from "node:assert/strict";
import test from "node:test";

import { authorColor } from "../plugin/nameColor.ts";
import { createRuntime } from "./componentRuntime.mjs";

const staff = { id: "staff", name: "Staff", color: "#0A0A0A" };
const ada = { id: "ada", name: "Ada", role: "Quiet", color: "#0A0A0A", roles: [{ id: "quiet", name: "Quiet", color: null }, staff] };
const guest = { id: "guest", name: "Guest", role: "Guest", color: "#C0C5CE" };
const colored = { colorString: "#0a0a0a", colorRoleName: "Staff" };
const post = member => ({ id: member.id + "-1", authorId: member.id, content: "Hi", createdAt: "2026-01-01T10:00:00.000Z" });

test("a name has the color and the name of its role, and the hosts' gray means no color", () => {
    assert.deepEqual(authorColor(ada), colored);
    assert.deepEqual(authorColor({ color: "#0A0A0A" }), { colorString: "#0a0a0a", colorRoleName: undefined });
    for (const color of ["#C0C5CE", "#c0c5ce", "", undefined]) assert.deepEqual(authorColor({ color }), {});
    assert.deepEqual(authorColor(undefined), {});
    const silver = { id: "silver", name: "Silver", color: "#C0C5CE" };
    assert.deepEqual(authorColor({ color: silver.color, roles: [silver] }), { colorString: "#c0c5ce", colorRoleName: "Silver" });
    assert.deepEqual(authorColor({ color: silver.color, roles: [] }), {});
});

test("messages and quotes give Discord's own header the author's color", () => {
    for (const [member, parent] of [[ada, guest], [guest, ada], [undefined, guest]]) {
        const ui = createRuntime();
        let author;
        const { DiscordMessage } = ui.load("DiscordMessage.tsx", "DiscordMessage", {
            getIntlMessage: key => key, getUserSettingLazy: () => ({ useSetting: () => false }), findByCodeLazy: () => () => ({ id: "1" }),
            findComponentByCodeLazy: code => code === "isReplyAuthorBlocked:" ? "quote" : () => null,
            ChatMessage: ({ intercord }) => { author = intercord.author; return intercord.reply; }, IconUtils: { getDefaultAvatarURL: () => "" }, Popout: () => null
        });
        const show = () => ui.render(DiscordMessage, {
            ids: { message: () => "1", member: () => "2" }, channel: {}, find() {}, groupId: "1", member, parentMember: parent,
            message: { ...post(member ?? ada), replyTo: "parent" }, parent: post(parent)
        });
        show();
        const expected = item => ({ nick: item?.name ?? "Unknown member", ...item === ada && colored });
        assert.deepEqual({ ...author }, expected(member));
        const [{ props: quote }] = ui.all(({ type }) => type === "quote");
        assert.deepEqual({ ...quote.repliedAuthor }, expected(parent));
        const first = author;
        show();
        assert.equal(author, first, "the header is memoized");
    }
});

test("the member list, the popout and the reply bar use Discord's name component, and names survive without it", () => {
    for (const broken of [false, true]) {
        const RoleName = "role-name";
        const ui = createRuntime();
        const { ColoredName } = ui.load("ColoredName.tsx", "ColoredName", {
            RoleName, default: ({ children, fallback }) => broken ? fallback() : children, __esModule: true
        });
        ui.render(ColoredName, { member: ada });
        const names = ui.all(({ type }) => type === RoleName).map(({ props }) => [props.name, props.colorString, props.roleName]);
        assert.deepEqual(names, broken ? [] : [["Ada", "#0a0a0a", "Staff"]]);
        if (broken) assert.equal(ui.text(), "Ada");
        ui.render(ColoredName, { member: guest });
        assert.equal(ui.text(), "Guest");
        assert.equal(ui.all(({ type }) => type === RoleName).length, 0);
    }
    const popout = createRuntime();
    const { MemberRoles } = popout.load("MemberRoles.tsx", "MemberRoles", { MemberRoles: undefined, Dialog: "dialog", Heading: "h3", ErrorBoundary: "div", ColoredName: "colored" });
    popout.render(MemberRoles, { ids: { guild: "1", role: id => id }, member: ada, find() {} });
    assert.equal(popout.all(({ type }) => type === "colored")[0].props.member, ada);

    const bar = createRuntime();
    const { Composer } = bar.load("Composer.tsx", "Composer", { ReplyBar: "bar" });
    bar.render(Composer, {
        room: { channel: { id: "general", name: "general", type: "text", canSend: true }, server: { members: [ada], canSend: true } },
        people: [ada], draft: { text: "", reply: post(ada) }, update() {}, send() {}, sent() {}
    });
    const [{ props }] = bar.all(({ type }) => type === "bar");
    assert.deepEqual([props.color, props.roleName], ["#0a0a0a", "Staff"]);
});
