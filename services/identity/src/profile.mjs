// What a community may be told about a person, besides the Discord user ID: the
// display name, the user name and the ID of the picture. All of it is text from
// outside. Discord's limits are 32 characters for both names. A field that does
// not fit is left out, so that an unusual name never stops a sign-in.

// Control, direction and line break characters. The gateway and client refuse
// the same ones.
const hidden = /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u;
// A name that shows nothing at all.
const blank = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u;

const fit = (value, pattern) => typeof value === "string" && pattern.test(value) ? value : null;

export function profileOf({ name, username, avatar }) {
    return Object.freeze({
        name: typeof name === "string" && Array.from(name).length <= 32 && !hidden.test(name) && !blank.test(name)
            ? name : null,
        username: fit(username, /^[a-z0-9_.]{2,32}$/),
        // A picture is only ever an ID. Discord's server holds the file.
        avatar: fit(avatar, /^(?:a_)?[0-9a-f]{32}$/)
    });
}

// The words for the consent page, or nothing if there is nothing to pass on.
// `escape` makes outside text safe for the page.
export function disclosure({ name, username, avatar }, escape) {
    const items = [
        name !== null && "Your Discord display name: " + escape(name),
        username !== null && "Your Discord user name: " + escape("@" + username),
        avatar !== null && "Your Discord picture"
    ].filter(Boolean);
    if (!items.length) return "";
    return "<p>This community also receives, and shows to its members:</p><ul>" +
        items.map(item => "<li>" + item + "</li>").join("") + "</ul>" +
        "<p>It receives them when you sign in, even if you then don't join. " +
        "Intercord removes them from the community's data when you leave or are removed. " +
        "Your messages stay, without your name and picture. Whoever runs the community could keep a copy.</p>";
}
