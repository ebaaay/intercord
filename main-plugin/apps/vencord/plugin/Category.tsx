import { findByCodeLazy } from "@webpack";
import { useMemo } from "@webpack/common";
import type { ComponentType } from "react";

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

interface Props {
    id: string;
    guildId: string;
    name: string;
    collapsed: boolean;
    onToggle: () => void;
    section: number;
}

type Renderer = ComponentType<{
    channel: unknown; position: number; disableManageChannels: boolean;
    intercord: Props;
}>;

let NativeCategory: Renderer;

// Capture the original guild category before Discord adds guild drag-and-drop.
export function captureCategory(wrap: (component: Renderer) => Renderer) {
    return (component: Renderer) => {
        NativeCategory = component;
        return wrap(component);
    };
}

export function Category(props: Props) {
    const channel = useMemo(() => makeChannel({
        id: props.id, guild_id: props.guildId, type: 4, name: props.name
    }), [props.id, props.guildId, props.name]);
    return <NativeCategory channel={channel} position={props.section} disableManageChannels intercord={props} />;
}
