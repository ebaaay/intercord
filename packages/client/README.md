# Intercord client library

A small TypeScript library that reads a public community from its host. It has no runtime dependency and uses only `fetch` and other APIs that Node.js and browsers share. It needs Node.js 22.18 or later in 22.x, or 24 or later. A browser needs a bundler that accepts TypeScript. The checks run in Node.js. No browser has been tested yet.

This is the first piece of [milestone 18](../../docs/compatibility-roadmap.md). It reads as a guest over REST. It has no bot accounts, tokens, writes, sign-in or Gateway events. The package is private to this repository and is not published to npm. Code in another workspace can import it as `@intercord/client`.

```js
import { connect, RateLimitedError } from "@intercord/client";

const host = await connect("https://games.example");
console.log(host.origin, host.communities);

const community = await host.community("retro");
const channels = await community.channels();
const general = channels.find(channel => channel.id === "general");

try {
    let left = 100;
    for await (const message of general.messages()) {
        console.log(message.createdAt, message.author.name, message.content);
        if (--left === 0) break;
    }
} catch (error) {
    if (!(error instanceof RateLimitedError)) throw error;
    console.log("Try again in", error.retryAfterMs, "ms");
}
```

The address is a placeholder. A [test](test/client.test.mjs) runs this example against a local server.

## What it reads

This is the API that hosts offer to guests. Messages come without their attachments and reactions. In a browser, the library can only read a host that allows it with CORS.

- `connect` reads [discovery](../../docs/server-design.md#joining-by-name). The document can name another operator origin, and all later reads go there. Look at `host.origin` before you read on.
- `community` takes a slug, or nothing for the default one, and checks that the host answers with the ID from discovery.
- `channels` lists what the host shows to guests. A type that the library does not know is passed on.
- `messages` goes from the newest message to the oldest. It uses the Discord-shaped v10 route for a channel with a `discordId`, and reads the next 50 only when the loop needs them. Other channels use v1, which has only the newest 50. A refused v10 read is never tried again on v1.

IDs are always strings, because many are larger than a JavaScript number can hold. They only have a meaning within one host. Communities that need a sign-in refuse the channel list with 401.

## Errors

All of these are a `HostError`.

| Class | Meaning |
| --- | --- |
| `UnreachableError` | No answer, no complete answer within the time limit, or a 5xx |
| `RefusedError` | The host said no. `status` has the HTTP status |
| `RateLimitedError` | The host asks for a pause of `retryAfterMs`, which is missing if the host named no usable wait. The library does not wait or retry by itself |
| `InvalidAnswerError` | A redirect, an answer that is too large, or one that the protocol does not allow |

After an error the iterator is finished, and its `next()` only says that it is done. That does not mean the end of the history. Call `messages()` again, which starts at the newest message.

An address that is no HTTPS origin throws a `TypeError` before any request, and an unknown slug a `RangeError`.

## What it checks

It sends no cookies, credentials or referrer, and follows no redirect. An answer may take ten seconds, or `connect(address, { timeoutMs })`, and has at most 16 KiB for discovery and community, and 1 MiB for channels and history. A wrong value in a field that the library returns or needs makes the whole answer invalid. Other fields are ignored. That includes attachments and embeds, so a message that has nothing else comes with empty `content`.

Only HTTPS on port 443 with a domain name is accepted. The exception is plain HTTP to `127.0.0.1`, `[::1]` or `localhost` for tests. Reads then stay at that address, whatever origin discovery names.

It cannot see which IP address a domain leads to. A server that reads hosts named by strangers must block private addresses itself, where the connection is made. Names and messages are untrusted text. Show them as text, never as HTML.

## Checks

`npm test` in the repository root runs the tests with local servers. With the [gateway's](../../services/elixir/gateway) toolchain on Linux, this reads the real sample gateway, more than one page long, and takes about half a minute:

```sh
mix deps.get --check-locked
node tools/check-client.mjs
```
