import { findByCodeLazy } from "@webpack";
import { useMemo } from "@webpack/common";
import type { ReactElement, ReactNode } from "react";

import type { Channel } from "./chat";
import { categoryKey, type ViewIds } from "./viewIds";

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

// Channel.render consults a tracked thread layout experiment even without a
// thread. Skip the lookup only for the local view. Between the two, some builds
// also ask whether an app channel shows its search. The bind above is in the same
// group, so without this match no community opens.
export const channelExperimentPatch = {
    match: /(?<=\.SIDEBAR_CHAT(?:\|\|[^;,]{1,120})?,\i=)\(0,\i\.\i\)\("Channel"\)/,
    replace: "!this.props.intercord&&$&"
};

type Render = () => ReactElement<{ children: ReactNode[] }>;
let render: Render | undefined;
export function bindChannelView(method: Render) {
    render = method;
}
export const channelViewBound = () => !!render;

interface Props {
    record: ChannelRecord;
    header: ReactNode;
    chat: ReactNode;
    members: ReactNode;
}

export type ChannelRecord = { id: string; guild_id: string; name: string; };

export function useChannelRecord(channel: Channel, ids: ViewIds): ChannelRecord {
    return useMemo(() => makeChannel({
        id: ids.channel(channel.id), guild_id: ids.guild, parent_id: ids.category(categoryKey(channel)),
        type: channel.type === "announcement" ? 5 : 0, name: channel.name, topic: channel.topic
    }), [channel, ids]);
}

// Run Channel.render with local render callbacks. Never mount the connected
// wrapper, the Discord upload target, call lifecycle, or route analytics.
export function ChannelView({ record, header, chat, members }: Props) {
    if (!render) throw new Error("Discord channel view renderer unavailable");
    const view = render.call({
        props: { channel: record, hasModalOpen: true, intercord: true },
        state: {},
        shouldRenderCall: () => false,
        isAppChannelSearchInSidebar: () => false,
        renderCall: () => null,
        renderEmbeddedActivityPanel: () => null,
        renderThreadSidebar: () => null,
        renderHeaderBar: () => header,
        renderChat: () => chat,
        renderSidebar: () => members
    });
    return view.props.children[1];
}
