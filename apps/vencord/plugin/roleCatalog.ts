// What a channel or category can allow or deny. Only what the host enforces
// today: a switch for anything else would promise something that does not happen.
export const channelPermissions = [
    { bit: 10n, name: "View Channels", detail: "See channels, except private ones." },
    { bit: 11n, name: "Send Messages", detail: "Post in text channels, and post and reply in forums." },
    { bit: 38n, name: "Send Messages in Threads", detail: "Reply in threads of text and announcement channels." },
    { bit: 35n, name: "Create Public Threads", detail: "Start threads that everyone who sees the channel can read." },
    { bit: 36n, name: "Create Private Threads", detail: "Start threads in text channels that only invited members and moderators can read." },
    { bit: 14n, name: "Embed Links", detail: "Show a card below messages with a link, if the host makes link previews. This needs Send Messages too." },
    { bit: 15n, name: "Attach Files", detail: "Add files to messages in text and announcement channels. This needs Send Messages too." },
    { bit: 16n, name: "Read Message History", detail: "Without this, text channels and forums stay closed." },
    { bit: 6n, name: "Add Reactions", detail: "Add an emoji that nobody has used on the message yet." },
    { bit: 17n, name: "Mention @everyone and All Roles", detail: "Mention everyone or any role in a message. Without this, such a mention stays plain text." },
    { bit: 49n, name: "Create Polls", detail: "Start polls in text and announcement channels. This needs Send Messages too." },
    { bit: 13n, name: "Manage Messages", detail: "Delete messages by other members. Posting in announcement channels needs this too." },
    { bit: 34n, name: "Manage Threads", detail: "Close, reopen and lock threads by other members, and see all private ones." },
    { bit: 51n, name: "Pin Messages", detail: "Allows pinning and unpinning messages." },
    { bit: 29n, name: "Manage Webhooks", detail: "Make, change and delete webhooks of text and announcement channels." },
    { bit: 52n, name: "Bypass Slowmode", detail: "Post without waiting for a channel's slowmode." },
    { bit: 20n, name: "Connect", detail: "Join voice channels." },
    { bit: 21n, name: "Speak", detail: "Talk in voice channels." },
    { bit: 9n, name: "Video", detail: "Share a camera or screen in voice channels." },
    { bit: 32n, name: "Request to Speak", detail: "Raise a hand in stage channels." },
    { bit: 22n, name: "Mute Members", detail: "Speak in stage channels, and decide who else does. Voice channels don’t use it yet." },
    { bit: 44n, name: "Create Events", detail: "Create events, and change or cancel one's own." },
    { bit: 33n, name: "Manage Events", detail: "Change or cancel events by other members." }
] as const;

export const rolePermissions = [
    ...channelPermissions,
    { bit: 0n, name: "Create Invites", detail: "Invite people to the server." },
    { bit: 1n, name: "Kick Members", detail: "Remove members below the highest assigned role." },
    { bit: 2n, name: "Ban Members", detail: "Ban members below the highest assigned role." },
    { bit: 4n, name: "Manage Channels", detail: "Change channels and categories." },
    { bit: 5n, name: "Manage Server", detail: "Change the server name, description and entry policy." },
    { bit: 7n, name: "View Audit Log", detail: "See who changed what on the server, also in private channels." },
    { bit: 28n, name: "Manage Roles", detail: "Manage roles below the highest assigned role." },
    { bit: 43n, name: "Create Expressions", detail: "Add custom emoji, and rename or remove your own." },
    { bit: 30n, name: "Manage Expressions", detail: "Rename or remove all custom emoji." },
    { bit: 40n, name: "Time Out Members", detail: "Time out members below the highest assigned role." },
    { bit: 3n, name: "Administrator", detail: "Grants all permissions and bypasses channel restrictions. Role rank still applies." }
] as const;

export const knownRoleBits = rolePermissions.reduce((mask, { bit }) => mask | 1n << bit, 0n);

export function withPermission(permissions: string, bit: bigint, on: boolean) {
    return String(on ? BigInt(permissions) | 1n << bit : BigInt(permissions) & ~(1n << bit));
}

export function hasPermission(permissions: string, bit: bigint) {
    return (BigInt(permissions) >> bit & 1n) === 1n;
}
