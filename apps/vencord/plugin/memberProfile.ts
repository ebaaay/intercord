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

// Discord's own server, so that no community learns who looks at a picture. Both
// parts have been checked to be digits and hex.
export function pictureAddress(discordId: string, avatar: string) {
    return `https://cdn.discordapp.com/avatars/${discordId}/${avatar}.png?size=80`;
}

// Words that sound like a rank or like Discord's mentions.
const reserved = ["everyone", "here", "system", "owner", "admin", "administrator", "moderator", "mod", "unknownmember"];

// What a reader takes a name for: without case, spacing, punctuation, symbols,
// invisible characters or a font's variants of letters.
function sound(text: string) {
    const bare = text.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{P}\p{S}]/gu, "").toLowerCase();
    return bare || text;
}

// Latin letters with look-alikes from another alphabet in one word.
const mixed = /^(?=.*\p{Script=Latin})(?=.*[\p{Script=Cyrillic}\p{Script=Greek}])/u;

type Person = { id: string; profile?: Profile; };

// Somebody without a name here, such as an author who has left.
export function neutralName(id: string) {
    return "Member " + id.slice(2, 10);
}

// What every screen calls a member. `memberLabels` has chosen the name.
export function forumMemberName(members: { id: string; name: string; }[], id: string) {
    return members.find(member => member.id === id)?.name ?? neutralName(id);
}

// What each member is called on screen. Anybody can copy a name, so one that
// sounds like a rank or like the neutral label is not used, and one that another
// member also goes by gets the user name beside it. So does one that ends in
// brackets, or it could copy "Ann (ann1)" as a whole.
export function memberLabels(people: Person[], roles: string[]) {
    const ranks = new Set([...reserved, ...roles.map(sound)]);
    const taken = (text: string) => ranks.has(sound(text)) || text.split(/\s+/).some(word => mixed.test(word)) ||
        /^\s*member\s+[\w-]{8}\s*$/iu.test(text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
    const bracketed = (text: string) =>
        /\p{Ps}.*\p{Pe}$/u.test(text.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}]/gu, ""));
    const count = (of: (profile: Profile) => (string | undefined)[]) => {
        const found = new Map<string, number>();
        for (const { profile = {} } of people) {
            for (const key of new Set(of(profile).flatMap(text => text ? [sound(text)] : []))) {
                found.set(key, (found.get(key) ?? 0) + 1);
            }
        }
        return found;
    };
    const names = count(({ global_name, username }) => [global_name, username]);
    const usernames = count(({ username }) => [username]);

    return new Map(people.map(({ id, profile: { global_name: name, username } = {} }) => {
        const short = id.slice(2, 10);
        const handle = username && !taken(username) ? username : undefined;
        const shown = name && !taken(name) ? name : handle;
        if (!shown) return [id, neutralName(id)];
        const key = sound(shown);
        // Discord gives a user name to one account only, so its owner keeps it.
        const own = username !== undefined && sound(username) === key;
        const others = own ? usernames.get(key)! - 1 : names.get(key)! - (name && sound(name) === key ? 1 : 0);
        return [id, others > 0 || bracketed(shown) ? `${shown} (${own && others > 0 ? short : handle ?? short})` : shown];
    }));
}
