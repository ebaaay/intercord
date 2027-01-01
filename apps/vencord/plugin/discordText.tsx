import { i18n } from "@webpack/common";

// Discord's own words in the app's language, by the hash of the message. The
// English text stands in if this Discord build no longer has that message, so
// that a menu entry never loses its name.
export function discordText(hash: string, english: string, values?: Record<string, string | number>): string {
    try {
        const message = i18n.t[hash];
        return (values ? i18n.intl.formatToPlainString(message, values) : i18n.intl.string(message)) || english;
    } catch {
        return english;
    }
}

export const leaveServer = () => discordText("J2TBi3", "Leave Server");
export const cancel = () => discordText("ETE/oC", "Cancel");
