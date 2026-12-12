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

export function validAddress(address: string) {
    const [host, slug, ...rest] = address.split("/");
    return !rest.length && host.length <= 253 && host.includes(".")
        && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
        && (slug === undefined || /^[a-z0-9-]{1,64}$/.test(slug));
}
