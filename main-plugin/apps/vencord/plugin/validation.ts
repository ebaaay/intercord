export function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function identifier(value: unknown) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("Invalid identifier");
    return value;
}

export function label(value: unknown, limit = 100, allowEmpty = false) {
    if (typeof value !== "string" || (!allowEmpty && !value.trim()) || Array.from(value).length > limit ||
        /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid display text");
    return value.trim();
}

export function snowflake(value: unknown) {
    if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) >= 1n << 64n) {
        throw new Error("Invalid Discord ID");
    }
    return value;
}

export function color(value: unknown) {
    if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("Invalid color");
    return value;
}

// The color of a name: that of the highest role with one. Black is Discord's
// value for "no color".
export function nameColor(roles: { color: string | null; }[]) {
    return roles.find(role => role.color && role.color !== "#000000")?.color ?? undefined;
}
