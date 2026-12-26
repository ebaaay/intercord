import { AccessibilityStore, useStateFromStores } from "@webpack/common";

// Hosts send this gray for people without a colored role. It suits Discord's dark
// themes only. Discord uses its own text color for such names, on every theme.
const uncolored = "#c0c5ce";

export interface NameColor {
    text?: string;
    dot?: string;
}

// Discord never changes a role color to make it readable. Its accessibility settings
// decide instead whether names have it, a dot beside them or nothing, and whether
// it follows the saturation setting.
export function nameColor(color: string | undefined, roleStyle: string, desaturate: boolean): NameColor {
    if (!color || color.toLowerCase() === uncolored || roleStyle === "hidden") return {};
    const shown = desaturate ? `hsl(from ${color} h calc(s * var(--saturation-factor, 1)) l)` : color;
    return roleStyle === "dot" ? { dot: shown } : { text: shown };
}

export function useNameColor() {
    const roleStyle = useStateFromStores([AccessibilityStore], () => AccessibilityStore.roleStyle);
    const desaturate = useStateFromStores([AccessibilityStore], () => AccessibilityStore.desaturateUserColors);
    return (color: string | undefined) => nameColor(color, roleStyle, desaturate);
}
