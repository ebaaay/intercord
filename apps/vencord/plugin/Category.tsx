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

// Stands in for the React.memo around the original guild category, which comes
// before Discord adds guild drag-and-drop.
export function captureCategory(memo: (component: Renderer) => Renderer) {
    return (component: Renderer) => NativeCategory = memo(component);
}

export function Category(props: Props) {
    const channel = useMemo(() => makeChannel({
        id: props.id, guild_id: props.guildId, type: 4, name: props.name
    }), [props.id, props.guildId, props.name]);
    return <NativeCategory channel={channel} position={props.section} disableManageChannels intercord={props} />;
}
