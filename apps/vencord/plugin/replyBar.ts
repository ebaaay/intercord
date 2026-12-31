import type { Patch } from "@utils/types";
import type { ComponentType, ReactNode } from "react";

interface Props {
    name: string;
    color?: string;
    roleName?: string;
    // Discord's switch for mentioning the author, on hosts that know it.
    toggle?: ReactNode;
    jump(): void;
    cancel(): void;
}

export let ReplyBar: ComponentType<Props> | undefined;
export function bindReplyBar(component: ComponentType<Props>) {
    ReplyBar = component;
}

// Reuse the reply bar's presentation without mounting the pending-reply
// store, Discord navigation, Discord's own mention toggle or thread suggestion hooks.
export function captureReplyBar(source: string) {
    const start = source.indexOf(".showThreadPromptOnReply&&");
    if (start < 0) return source;
    const bar = source.slice(start, start + 3600);
    const shell = bar.match(/;return(\(0,\w+\.jsx\)\("div",\{className:\w+\.\w+,children:\(0,\w+\.jsxs\)\("div",\{className:\w+\.\w+,children:\[\(0,\w+\.jsxs\)\("div",\{className:\w+\.\w+,children:\[\(0,\w+\.jsx\)\(\w+\.\w+,\{id:)\w+,children:(\w+\.intl\.formatToPlainString\(\w+\.t\.EpJL4E),\{username:\w+\}\)\}\),(\(0,\w+\.jsx\)\(\w+\.\w+,\{)onClick:/);
    const text = bar.match(/(focusProps:\{offset:\{top:-8,right:-4,bottom:-8,left:-4\}\},children:\(0,\w+\.jsx\)\(\w+\.\w+,\{color:"text-default",className:\w+\(\)\(\w+\.\w+,\w+\.\w+\),variant:"body-sm\/normal",children:\w+\.intl\.format\(\w+\.t\["8E4GxS"\],\{userHook:)/);
    const name = bar.match(/(\(0,\w+\.jsx\)\(\w+\.\w+,\{className:\w+\.\w+,name:)\w+,colorString:\w+,colorStrings:\w+,roleName:/);
    const actions = bar.match(/(\(0,\w+\.jsxs\)\("div",\{className:\w+\.\w+,children:\[)\w+&&\(0,\w+\.jsxs\)\(\w+\.Fragment/);
    const close = bar.match(/(\(0,\w+\.jsx\)\(\w+,\{onClick:)function\(\w+\)\{[^{}]{1,100}\},("aria-label":\w+\.intl\.string\(\w+\.t\.jSnJGT\))\}\)/);
    if (!shell || !text || !name || !actions || !close) return source;
    const render = shell[1] + '"ic-reply-description",children:' + shell[2] + ',{username:ic.name})}),' +
        shell[3] + 'onClick:ic.jump,' + text[1] + '(_,key)=>' + name[1] + 'ic.name,colorString:ic.color,roleName:ic.roleName},key)})})}),' +
        actions[1] + 'ic.toggle,' + close[1] + 'ic.cancel,' + close[2] + '})]})]})]})})';
    return source.slice(0, -1) + ';$self.bindReplyBar(ic=>' + render + ')}';
}

export const replyBarPatch: Omit<Patch, "plugin"> = {
    find: "channel-reply-bar-a11y-description",
    replacement: { match: /^.+$/, replace: captureReplyBar }
};
