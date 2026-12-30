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

// Characters that show nothing or only a gap.
const unseen = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{White_Space}\u2800]/gu;
const look = (text: string) => text.normalize("NFKC").replace(unseen, "").toLowerCase();

// What a reader takes a name for: also without punctuation and symbols, unless
// there is nothing else.
const sound = (text: string) => look(text).replace(/[\p{P}\p{S}]/gu, "") || look(text);

// Latin letters beside those of another alphabet in one word, which can look the
// same. The scripts of East Asia have none, and names there mix them.
const mixed = /^(?=.*\p{Script=Latin})(?=.*(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\p{L})/u;

// The neutral label, also between other signs.
const neutral = /^[^\p{L}\p{N}]*member[^\p{L}\p{N}]+[\w-]{8}[^\p{L}\p{N}]*$/u;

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
// sounds like a rank or like the neutral label is not used. Where several go by
// the same name, all of them get the user name beside it, and nobody keeps the
// plain one. So does a name with brackets, or it could copy "Ann (ann1)" as a
// whole.
export function memberLabels(people: Person[], roles: string[]) {
    const ranks = new Set([...reserved, ...roles.map(sound)]);
    // Only an ordinary space ends a word. A thin one looks like none.
    const taken = (text: string) => !look(text) || ranks.has(sound(text)) || text.split(" ").some(word => mixed.test(word)) ||
        neutral.test(text.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "").toLowerCase());
    const names = new Map<string, number>();
    for (const { profile: { global_name, username } = {} } of people) {
        for (const key of new Set([global_name, username].flatMap(text => text ? [sound(text)] : []))) {
            names.set(key, (names.get(key) ?? 0) + 1);
        }
    }

    const chosen = people.map(({ id, profile: { global_name: name, username } = {} }) => {
        const short = id.slice(2, 10);
        const handle = username && !taken(username) ? username : undefined;
        // Wide gaps could push what follows out of sight.
        const shown = name && !taken(name) ? name.replace(/[\p{White_Space}\u2800]+/gu, " ").trim() : handle;
        if (!shown) return { id, label: neutralName(id) };
        const beside = names.get(sound(shown))! > 1 || /\p{Ps}.*\p{Pe}/u.test(look(shown));
        return { id, label: beside ? `${shown} (${handle ?? short})` : shown, exact: `${shown} (${short})` };
    });
    // Only a community that invents people has two with one user name.
    const finished = new Map<string, number>();
    for (const { label } of chosen) finished.set(look(label), (finished.get(look(label)) ?? 0) + 1);
    return new Map(chosen.map(({ id, label, exact }) => [id, finished.get(look(label))! > 1 && exact ? exact : label]));
}
