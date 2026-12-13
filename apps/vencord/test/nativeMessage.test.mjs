import assert from "node:assert/strict";
import test from "node:test";
import { nativeMessagePatches } from "../plugin/nativeMessage.ts";

test("reply injection only targets the chat row, leaving the preview and Discord path intact", () => {
    const patch = nativeMessagePatches[0].replacement.find(p => p.match.source.startsWith("childrenRepliedMessage:"));
    // Vencord expands its identifier placeholder before applying a patch.
    const pattern = new RegExp(patch.match.source.replaceAll("\\i", "[$\\w]+"), "g");
    const args = "render({replyMessage:r,isReplySpineClickable:!0})";
    const preview = "childrenRepliedMessage:m.type===types.api.REPLY&&" + args + ",childrenHeader:header";
    const body = "only||m.type!==types.api.REPLY?void 0:" + args + ",childrenExecutedCommand:cmd";
    const fixture = preview + ";childrenRepliedMessage:" + body;
    assert.equal(fixture.replace(pattern, patch.replace),
        preview + ";childrenRepliedMessage:icLocal?icLocal.reply:" + body);
});
