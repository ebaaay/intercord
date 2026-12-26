export interface Pin {
    name: string;
    address: string;
    after: number;
}

// Match the top-level server group, including the optional Vencord ServerListAPI prefix.
export const groupMap = /(?<=gap:"xs",children:(?:Vencord\.Api\.ServerList\.renderAll\(Vencord\.Api\.ServerList\.ServerListRenderPosition\.In\)\.concat\()?)[$\w]+\.map\(\([$\w]+,[$\w]+\)=>[$\w]+\([$\w]+,[$\w]+,[$\w]+\.length\)\)/;

export function interleave<T>(native: readonly T[], pins: readonly Pin[], render: (pin: Pin) => T): T[] {
    const slots = new Map<number, T[]>();
    for (const pin of pins) {
        const index = Math.min(pin.after, native.length);
        if (!slots.has(index)) slots.set(index, []);
        slots.get(index)!.push(render(pin));
    }
    const result: T[] = [];
    for (let i = 0; i <= native.length; i++) {
        result.push(...slots.get(i) ?? []);
        if (i < native.length) result.push(native[i]);
    }
    return result;
}

// The longest name that the sidebar editor accepts.
export const MAX_SHORTCUT = 48;

function shortcutName(name: string) {
    let short = "";
    for (const character of name) {
        if (short.length + character.length > MAX_SHORTCUT) break;
        short += character;
    }
    return short.trim();
}

// The shortcuts after a community changed its name. One that a person named
// themselves keeps its name.
export function renamePins(pins: readonly Pin[], address: string, before: string, after: string): Pin[] | undefined {
    const pin = pins.find(entry => entry.address === address);
    if (!pin || before === after || pin.name !== before && pin.name !== shortcutName(before)) return undefined;
    const name = shortcutName(after);
    return name === pin.name ? undefined : pins.map(entry => entry === pin ? { ...entry, name } : entry);
}
