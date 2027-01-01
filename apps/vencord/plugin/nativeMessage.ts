import type { Patch } from "@utils/types";
import type { ComponentType, ReactNode } from "react";

interface RowProps {
    id: string;
    message: { id: string; };
    channel: { id: string; };
    compact: boolean;
    groupId: string;
    intercord: {
        buttons: ReactNode;
        reply?: ReactNode;
        editor?: ReactNode;
        describedBy?: string;
        author: { nick: string; colorString?: string; colorRoleName?: string; };
        // What Discord's own icon of a role takes.
        roleIcon?: { src: string; name?: string; size: number; };
    };
}

export let ChatMessage: ComponentType<RowProps>;

export function bindNativeMessage(component: typeof ChatMessage) {
    ChatMessage = component;
}

// Capture the same memoized row Discord mounts in the channel stream. All
// substitutions are grouped so a build change cannot expose a partially
// adapted row. The marker is a local React prop, never part of a server record.
export const nativeMessagePatches: Omit<Patch, "plugin">[] = [{
    find: "Message must not be a thread starter message",
    group: true,
    replacement: [
        {
            match: /let (\i)=\i\.memo\(function\(\i\)\{let .{0,360}?"Message must not be a thread starter message".{0,6000}?`bg-flash-\$\{\i\}`\):\i\}\)(?=[;}])/,
            replace: "$&;$self.bindNativeMessage($1)"
        },
        {
            match: /"Message must not be a thread starter message"\);/,
            replace: "$&const icLocal=arguments[0].intercord;"
        },
        {
            match: /(onFocus:\i,onBlur:\i,)(onContextMenu:\i,onKeyDown:\i,onClick:\i)(?=,compact:\i,contentOnly:)/,
            replace: '$1...icLocal?{"aria-describedby":icLocal.describedBy}:{$2}'
        },
        {
            // Discord reads the author's name color and role icon from its guild stores. Only the chat row has this ternary.
            match: /(childrenHeader:(?:\i\|\|)?\i\?void 0:\i\(\{messageProps:\i,setPopout:\i,messagePopouts:\i,replyReference:\i,author:)(\i,repliedMessage:\i,roleIcon:)(?=\i\})/,
            replace: "$1icLocal?icLocal.author:$2icLocal?icLocal.roleIcon:"
        },
        {
            // The local list item also holds the date and attachments, so the native one becomes a plain box.
            match: /"li",\{id:(\i),className:(\i\.\i),"aria-setsize":-1,/,
            replace: 'icLocal?"div":"li",{id:$1,className:$2,"aria-setsize":icLocal?void 0:-1,'
        },
        {
            // Bypass Discord's reference lookup and jump handlers for local quotes.
            match: /childrenRepliedMessage:(?=\i\|\|\i\.type!==\i\.\i\.REPLY\?void 0:.{0,240}?replyMessage:\i,isReplySpineClickable:!0\}\),childrenExecutedCommand:)/,
            replace: "$&icLocal?icLocal.reply:"
        },
        {
            match: /childrenAccessories:(?=(?:\i\?void 0:)?\(0,\i\.\i\)\(\{channelMessageProps:\i,hasSpoilerEmbeds:.{0,270}?hideActivityInvite:\i\}\),childrenButtons:)/,
            replace: "$&icLocal?null:"
        },
        {
            match: /childrenMessageContent:(?=\i,onMouseMove:\i,onMouseLeave:\i,hasThread:)/,
            replace: "$&icLocal?.editor??"
        },
        // A local record never participates in Discord conversation experiments.
        {
            match: /function\(\i,\i\)\{(?=let\{enabled:\i\}=\i\.\i\.useConfig\(\{location:"useMessageConversation")/,
            replace: "$&if(icLocal)return null;"
        },
        {
            match: /\(0,\i\.\i\)\(\i\.guild_id,"ChatMessage"\)/,
            replace: "icLocal?false:$&"
        },
        // Keep the row's hover/focus gating, placement and toolbar component.
        // Replace only its permission-aware Discord action factory.
        {
            match: /messageWindow:\i,setPopout:\i,showEmojiPicker:\i,showEmojiBurstPicker:\i,showMoreUtilities:/,
            replace: "intercord:icLocal,$&"
        },
        {
            match: /(\i)=function\((\i)\)\{let\{message:\i\}=\i;return \i\.state!==\i\.\i\.SEND_FAILED\?\(0,\i\.jsx\)\(\i,\{\.\.\.\i\}\):null\}\((\i)\);return /,
            replace: (_match: string, _name: string, _param: string, props: string) =>
                _match.replace("=function", `=${props}.intercord?${props}.intercord.buttons:function`)
        }
    ]
}];
