// What a channel or category can allow or deny. Only what the host enforces
// today: a switch for anything else would promise something that does not happen.
export const channelPermissions = [
    { bit: 10n, name: "View Channels", detail: "See channels, except private ones." },
    { bit: 11n, name: "Send Messages", detail: "Post in text channels, and post and reply in forums." },
    { bit: 15n, name: "Attach Files", detail: "Add files to messages in text and announcement channels. This needs Send Messages too." },
    { bit: 16n, name: "Read Message History", detail: "Without this, text channels and forums stay closed." },
    { bit: 6n, name: "Add Reactions", detail: "Add an emoji that nobody has used on the message yet." },
    { bit: 13n, name: "Manage Messages", detail: "Delete messages by other members. Posting in announcement channels needs this too." },
    { bit: 52n, name: "Bypass Slowmode", detail: "Post without waiting for a channel's slowmode." },
    { bit: 20n, name: "Connect", detail: "Join voice channels." },
    { bit: 21n, name: "Speak", detail: "Talk in voice channels." }
] as const;

export function hasPermission(permissions: string, bit: bigint) {
    return (BigInt(permissions) >> bit & 1n) === 1n;
}
