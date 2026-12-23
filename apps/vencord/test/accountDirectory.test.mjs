import assert from "node:assert/strict";
import test from "node:test";
import { AccountDirectoryConflict, accountBookmarks, bookmarkFromAddress, httpAccountDirectory, markCommunityLeft, mergeAccountDirectory,
    parseAccountDirectory, setAccountBookmarks, syncAccountDirectory, upsertCommunity } from "../plugin/accountDirectory.ts";

const account = "123456789012345678";
const origin = "https://chat.example";
const id = "retro";
const now = "2026-12-23T00:00:00.000Z";

function bookmark(overrides = {}) {
    return { origin, communityId: id, domain: "chat.example", slug: "retro", name: "Retro Games", state: "joined", lastSeen: now, ...overrides };
}

test("account directory accepts scoped bookmarks and rejects duplicate communities", () => {
    const parsed = parseAccountDirectory({ version: 1, accountId: account, communities: [bookmark()] }, account);
    assert.equal(parsed.communities[0].communityId, id);
    assert.throws(() => parseAccountDirectory({ version: 1, accountId: account, communities: [bookmark(), bookmark()] }, account));
    assert.throws(() => parseAccountDirectory({ version: 1, accountId: "other", communities: [bookmark()] }, account));
});

test("account bookmarks key by immutable origin and community ID", () => {
    const changedName = bookmark({ name: "Renamed" });
    assert.deepEqual(upsertCommunity([bookmark()], changedName), [changedName]);
    const otherHost = bookmark({ origin: "https://other.example", domain: "other.example" });
    assert.equal(upsertCommunity([bookmark()], otherHost).length, 2);
});

test("leave creates a tombstone and preserves an offline bookmark", () => {
    const left = markCommunityLeft([bookmark()], origin, id, "2026-12-24T00:00:00.000Z");
    assert.equal(left[0].state, "left");
    const offline = bookmarkFromAddress("chat.example/retro", origin, id, "Retro Games", "offline", now);
    assert.equal(upsertCommunity(left, offline)[0].state, "offline");
});

test("leave creates a tombstone when local settings have no bookmark", () => {
    const left = markCommunityLeft([], origin, id, now, {
        domain: "chat.example", slug: "retro", name: "Retro Games"
    });
    assert.deepEqual(left, [bookmark({ state: "left" })]);
});

test("bookmark address parsing keeps slug separate from immutable community identity", () => {
    const row = bookmarkFromAddress("chat.example/retro", origin, id, "Retro Games", "joined", now);
    assert.equal(row.slug, "retro");
    assert.throws(() => bookmarkFromAddress("https://other.example/retro", origin, id, "Retro Games", "joined", now));
});

test("bookmarks allow a discovery domain and operator origin to differ", () => {
    const row = bookmarkFromAddress("games.example/retro", "https://chat.host.example", id, "Retro Games", "joined", now);
    assert.equal(row.domain, "games.example");
    assert.throws(() => bookmarkFromAddress("games.example/retro", "https://chat.host.example:8443", id, "Retro Games", "joined", now));
    assert.throws(() => bookmarkFromAddress("games.example/retro", "https://localhost", id, "Retro Games", "joined", now));
});

test("directory merge keeps the newest bookmark and tombstones win ties", () => {
    const older = bookmark({ lastSeen: "2026-12-22T00:00:00.000Z" });
    const newer = bookmark({ state: "left", lastSeen: now });
    const merged = mergeAccountDirectory(
        { version: 1, accountId: account, communities: [newer] },
        { version: 1, accountId: account, communities: [older], revision: 4 }
    );
    assert.deepEqual(merged.communities, [newer]);
    assert.equal(merged.revision, 4);
});

test("directory sync performs an optimistic revision write and reconciles one conflict", async () => {
    const calls = [];
    let conflict = true;
    const transport = {
        async load() {
            calls.push(["load"]);
            return { version: 1, accountId: account, communities: [], revision: conflict ? 2 : 3 };
        },
        async save(_accountId, document, revision) {
            calls.push(["save", revision, document.communities.length]);
            if (conflict) {
                conflict = false;
                throw new AccountDirectoryConflict();
            }
            return { ...document, revision: 4 };
        }
    };
    const result = await syncAccountDirectory(account, { version: 1, accountId: account, communities: [bookmark()] }, transport);
    assert.equal(result.revision, 4);
    assert.deepEqual(calls, [["load"], ["save", 2, 1], ["load"], ["save", 3, 1]]);
});

test("HTTP directory transport pins a bare HTTPS origin and sends revision conditions", async () => {
    const requests = [];
    const fetcher = async (url, options) => {
        requests.push([url, options]);
        return new Response(JSON.stringify({ version: 1, accountId: account, communities: [], revision: 7 }), { status: 200 });
    };
    const transport = httpAccountDirectory("https://directory.example", fetcher);
    await transport.load(account);
    await transport.save(account, { version: 1, accountId: account, communities: [] }, 7);
    assert.equal(requests[0][0], `https://directory.example/v1/accounts/${account}/communities`);
    assert.equal(requests[1][1].headers["if-match"], '"7"');
    assert.throws(() => httpAccountDirectory("https://directory.example/path"), /bare HTTPS/);
    assert.throws(() => httpAccountDirectory("https://DIRECTORY.example"), /bare HTTPS/);
});

test("account bookmark storage is scoped to the active Discord account", () => {
    const other = bookmark({ communityId: "0194ad36-298f-7b7a-aee5-a860e50fef24" });
    const stored = setAccountBookmarks({ [account]: [bookmark()] }, account, [other]);
    assert.deepEqual(accountBookmarks(stored, account), [other]);
    assert.deepEqual(accountBookmarks(stored, "987654321098765432"), []);
    assert.throws(() => accountBookmarks({ [account]: [bookmark()] }, "bad-id"));
});
