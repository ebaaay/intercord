import type { Member } from "./chat";

// Older hosts send this gray for people without a colored role. It suits Discord's
// dark themes only. Discord has no color for such names, so they take the theme's.
const uncolored = "#c0c5ce";

// In the form that Discord's own name components take. They apply the person's
// settings: the color in names, as a dot beside them or not at all, and saturation.
export function authorColor(member: Pick<Member, "color" | "roles"> | undefined) {
    const color = member?.color?.toLowerCase();
    if (!color) return {};
    const role = member?.roles?.find(role => role.color?.toLowerCase() === color);
    if (color === uncolored && !role) return {};
    return { colorString: color, colorRoleName: role?.name };
}
