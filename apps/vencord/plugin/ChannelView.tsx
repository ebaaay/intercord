import { findByCodeLazy } from "@webpack";
import { useMemo } from "@webpack/common";
import type { ReactElement, ReactNode } from "react";

import type { Channel } from "./chat";

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

// Channel.render consults a tracked thread layout experiment even without a
// thread. Skip the lookup only for the local view.
export const channelExperimentPatch = {
    match: /(?<=\.SIDEBAR_CHAT,\i=)\(0,\i\.\i\)\("Channel"\)/,
    replace: "!this.props.intercord&&$&"
};

type Render = () => ReactElement<{ children: ReactNode[] }>;
let render: Render;
export function bindChannelView(method: Render) {
    render = method;
}

interface Props {
    channel: Channel;
    header: ReactNode;
    chat: ReactNode;
    members: ReactNode;
}

// Run Channel.render with local render callbacks. Never mount the connected
// wrapper, the Discord upload target, call lifecycle, or route analytics.
export function ChannelView({ channel, header, chat, members }: Props) {
    const record = useMemo(() => makeChannel({
        id: "0", guild_id: "0", type: channel.type === "announcement" ? 5 : 0,
        name: channel.name, topic: channel.topic
    }), [channel]);
    const view = render.call({
        props: { channel: record, hasModalOpen: true, intercord: true },
        state: {},
        shouldRenderCall: () => false,
        renderCall: () => null,
        renderEmbeddedActivityPanel: () => null,
        renderThreadSidebar: () => null,
        renderHeaderBar: () => header,
        renderChat: () => chat,
        renderSidebar: () => members
    });
    return view.props.children[1];
}
