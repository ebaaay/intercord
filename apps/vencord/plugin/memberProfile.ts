// The display name, user name and picture ID that go to a community. All of it
// is text from outside, and none of it says who somebody is: the Discord user ID
// does. The gateway and worker apply the same limits.

export type Profile = { username?: string; global_name?: string; avatar?: string; };

const hidden = /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
// A name that shows nothing at all. U+2800 is an empty Braille pattern.
const blank = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

const fits = {
    username: (value: string) => /^[a-z0-9_.]{2,32}$/.test(value),
    global_name: (value: string) => Array.from(value).length <= 32 && !hidden.test(value) && !blank.test(value),
    // Only Discord's ID of a picture, never an address or a file.
    avatar: (value: string) => /^(a_)?[0-9a-f]{32}$/.test(value)
};

// The fields that fit. The others are left out.
export function profileOf(value: Record<string, unknown>): Profile {
    const profile: Profile = {};
    for (const field of ["username", "global_name", "avatar"] as const) {
        const text = value[field];
        if (typeof text === "string" && fits[field](text)) profile[field] = text;
    }
    return profile;
}

// What a person reads before they join. Empty if nothing goes with their ID.
export function joinDisclosure({ username, global_name, avatar }: Profile) {
    const parts = [
        global_name !== undefined && `display name "${global_name}"`,
        username !== undefined && "user name @" + username,
        avatar !== undefined && "picture"
    ].filter((part): part is string => !!part);
    if (!parts.length) return "";
    const last = parts.pop()!;
    const list = parts.length ? parts.join(", ") + " and " + last : last;
    return "This community keeps your Discord " + list + ", and shows it to its members.";
}
