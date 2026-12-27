import { color, identifier, label, record, snowflake } from "./validation";

interface GuildSnapshot {
    version: 1;
    id: string;
}

export function parseSnapshotMetadata(metadata: unknown): GuildSnapshot | undefined {
    if (!record(metadata) || !("guildSnapshot" in metadata)) return;
    const snapshot = metadata.guildSnapshot;
    if (!record(snapshot) || snapshot.version !== 1) throw new Error("Unsupported guild snapshot");
    return { version: 1, id: snowflake(snapshot.id) };
}

function rows(value: unknown, max: number) {
    if (!Array.isArray(value) || value.length > max || !value.every(record)) throw new Error("Invalid snapshot list");
    return value;
}

function reference(index: Map<string, string>, value: unknown) {
    const local = index.get(snowflake(value));
    if (local === undefined) throw new Error("Unknown snapshot reference");
    return local;
}

// Resolve wire IDs inside this response only. parseChannels validates the resulting
// local directory, including role hierarchy, permissions and channel visibility.
export function normalizeSnapshot(doc: unknown, guild: GuildSnapshot, communityId: string, name: string) {
    if (!record(doc) || doc.intercord_version !== guild.version || doc.id !== guild.id ||
        doc.intercord_id !== communityId || label(doc.name) !== name) throw new Error("Invalid guild snapshot");

    const ids = new Set<string>();
    function claim(value: unknown) {
        const id = snowflake(value);
        if (ids.has(id)) throw new Error("Duplicate snapshot ID");
        ids.add(id);
        return id;
    }

    const roleIds = new Map<string, string>();
    const roles = rows(doc.roles, 250).map(role => {
        const discordId = claim(role.id);
        const id = identifier(role.intercord_id);
        const hex = role.intercord_color === null ? null : color(role.intercord_color);
        if ((id === "everyone") !== (discordId === guild.id) ||
            role.color !== (hex === null ? 0 : parseInt(hex.slice(1), 16))) throw new Error("Invalid snapshot role");
        roleIds.set(discordId, id);
        return { id, discordId, color: hex, name: role.name, hoist: role.hoist, position: role.position, permissions: role.permissions };
    });

    const memberIds = new Map<string, string>();
    const members = rows(doc.members, 1000).map(member => {
        const { user } = member;
        if (!record(user) || user.avatar !== null || user.discriminator !== "0" ||
            !Array.isArray(member.roles) || member.roles.length > roles.length) throw new Error("Invalid snapshot member");
        const discordId = claim(user.id);
        const id = identifier(user.username);
        memberIds.set(discordId, id);
        return { id, discordId, name: user.global_name, roleIds: member.roles.map(value => reference(roleIds, value)) };
    });

    const categories = new Map<string, string>();
    const ordered = rows(doc.channels, 400).map(channel => {
        const { position } = channel;
        if (channel.guild_id !== guild.id || typeof position !== "number" || !Number.isInteger(position)) {
            throw new Error("Invalid snapshot channel");
        }
        const discordId = claim(channel.id);
        if (channel.type === 4) {
            if (channel.parent_id !== null || categories.size >= 200) throw new Error("Invalid category");
            rows(channel.permission_overwrites, 0);
            categories.set(discordId, label(channel.name));
        }
        return { channel, discordId, position };
    }).sort((a, b) => a.position - b.position);

    const channels: Record<string, unknown>[] = [];
    for (const [index, { channel, discordId, position }] of ordered.entries()) {
        if (position !== index) throw new Error("Invalid channel order");
        if (channel.type === 4) continue;
        if (channel.type !== 0 && channel.type !== 5) throw new Error("Unsupported channel type");
        const permissionOverwrites = rows(channel.permission_overwrites, 1000).map(overwrite => {
            if (overwrite.type !== 0 && overwrite.type !== 1) throw new Error("Invalid overwrite type");
            const role = overwrite.type === 0;
            return {
                type: role ? "role" : "member", id: reference(role ? roleIds : memberIds, overwrite.id),
                allow: overwrite.allow, deny: overwrite.deny
            };
        });
        const latest = channel.intercord_latest_message_id;
        channels.push({
            id: channel.intercord_id, discordId, name: channel.name, topic: channel.topic,
            type: channel.type === 0 ? "text" : "announcement", permissionOverwrites,
            categoryId: channel.parent_id, category: reference(categories, channel.parent_id),
            publicPermissions: channel.intercord_public_permissions, guestPermissions: channel.intercord_guest_permissions,
            ...latest !== null && { latestMessageId: identifier(latest) }
        });
    }
    return { ownerId: reference(memberIds, doc.owner_id), roles, members, channels };
}
