// What a community may be told about a person, besides the Discord user ID: the
// display name, the user name and the ID of the picture. All of it is text from
// outside. Discord's limits are 32 characters for both names. A field that does
// not fit is left out, so that an unusual name never stops a sign-in.

// Control, direction and line break characters. The gateway and client refuse
// the same ones.
const hidden = /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u;
// A name that shows nothing at all. U+2800 is an empty Braille pattern.
const blank = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]*$/u;

const fit = (value, pattern) => typeof value === "string" && pattern.test(value) ? value : null;

export function profileOf({ username, global_name, avatar }) {
    return Object.freeze({
        username: fit(username, /^[a-z0-9_.]{2,32}$/),
        global_name: typeof global_name === "string" && Array.from(global_name).length <= 32 && !hidden.test(global_name) &&
            !blank.test(global_name) ? global_name : null,
        // A picture is only ever an ID. Discord's server holds the file.
        avatar: fit(avatar, /^(?:a_)?[0-9a-f]{32}$/)
    });
}

// The words for the consent page, or nothing if there is nothing to pass on.
// `escape` makes outside text safe for the page.
export function disclosure({ username, global_name, avatar }, escape) {
    const items = [
        global_name !== null && "Your Discord display name: " + escape(global_name),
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
