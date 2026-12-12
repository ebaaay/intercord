import { findByCodeLazy } from "@webpack";
import { useMemo } from "@webpack/common";
import type { ComponentType } from "react";

const makeChannel = findByCodeLazy(".GUILD_TEXT]", "fromServer)");

interface Props {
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
        id: String(props.section + 1), guild_id: "0", type: 4, name: props.name
    }), [props.section, props.name]);
    return <NativeCategory channel={channel} position={props.section} disableManageChannels intercord={props} />;
}
