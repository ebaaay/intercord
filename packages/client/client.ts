// Reads public communities over a host's REST API, in Node.js and in browsers.
import { parseCommunity, parseDirectory, parseDiscordHistory, parseDiscovery, parseHistory, parseOrigin, PAGE_SIZE } from "./answers.ts";
import type { ChannelInfo, Member, Message } from "./answers.ts";
import { readJson } from "./request.ts";

export type { Author, ChannelInfo, Message } from "./answers.ts";
export { HostError, InvalidAnswerError, RateLimitedError, RefusedError, UnreachableError } from "./request.ts";

export interface Channel extends ChannelInfo {
    /** Reads the history, newest message first. Older pages are read only when they are needed. */
    messages(): AsyncGenerator<Message, void, undefined>;
}

export interface Community {
    id: string;
    name: string;
    /** The channels that the host lists for guests. */
    channels(): Promise<Channel[]>;
}

export interface Host {
    /** Where all later reads go. Discovery may name another origin than the one asked. */
    origin: string;
    /** Each community once. Several slugs can name the same one. */
    communities: { id: string; slugs: string[]; isDefault: boolean; }[];
    /** Reads the community with this slug, or the default one. */
    community(slug?: string): Promise<Community>;
}

const SMALL = 16 * 1024;
const LARGE = 1024 * 1024;

/**
 * Reads the discovery document at an HTTPS origin. The time limit counts for each request.
 * Compare `origin` in the result with what you expect before you read on.
 */
export async function connect(address: string, { timeoutMs = 10_000 } = {}): Promise<Host> {
    const asked = parseOrigin(address);
    const discovery = parseDiscovery(await readJson(asked.origin + "/.well-known/communities", SMALL, timeoutMs));
    // A local gateway names its public address, which leads elsewhere or nowhere.
    const origin = asked.loopback ? asked.origin : discovery.origin;
    const read = (path: string, maxBytes: number) => readJson(origin + path, maxBytes, timeoutMs);
    const slugs = Object.entries(discovery.communities);
    return {
        origin,
        communities: [...new Set(Object.values(discovery.communities))].map(id => ({
            id, slugs: slugs.filter(entry => entry[1] === id).map(([slug]) => slug),
            isDefault: discovery.communities[discovery.default] === id
        })),
        async community(slug = discovery.default) {
            const id = slugs.find(entry => entry[0] === slug)?.[1];
            if (id === undefined) throw new RangeError("The host lists no community with this slug");
            const name = parseCommunity(await read(`/v1/communities/${id}`, SMALL), id);
            return {
                id, name,
                async channels() {
                    const { channels, members } = parseDirectory(await read(`/v1/communities/${id}/channels`, LARGE));
                    return channels.map(channel => ({ ...channel, messages: () => history(read, channel, members) }));
                }
            };
        }
    };
}

// The directory alone decides on the route. A host that refuses or breaks the
// Discord-shaped one has answered, and asking v1 as well would go around that.
async function* history(read: (path: string, maxBytes: number) => Promise<unknown>, { id, discordId }: ChannelInfo, members: Member[]) {
    if (discordId === undefined) {
        // This route has only the newest messages and no older pages.
        yield* parseHistory(await read(`/v1/channels/${id}/messages`, LARGE), members);
        return;
    }
    let before: string | undefined;
    do {
        const path = `/api/v10/channels/${discordId}/messages?limit=${PAGE_SIZE}` + (before === undefined ? "" : `&before=${before}`);
        const page: Message[] = parseDiscordHistory(await read(path, LARGE), discordId, members, before);
        yield* page;
        // Only an empty page is the end.
        before = page.at(-1)?.discordId;
    } while (before !== undefined);
}
