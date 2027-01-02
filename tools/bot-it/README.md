# A bot with the real discord.js

`bot.mjs` is an ordinary bot with discord.js from npm, pinned in the lockfile and unchanged. It answers every message once. The port test `bot_client::answers_each_message_once_until_its_token_ends` in [services/storage-mongo](../../services/storage-mongo/tests/port/bot_client.rs) starts it against the real gateway, storage worker and MongoDB.

The bot runs in a network namespace of its own, which has nothing but one TLS server for `intercord.test`. There is no route and no name server, so it can reach no other host. `front.mjs` is that server. It passes everything to `relay.mjs` outside, which stands where the host's web server stands and cuts the connections on request.

What the test shows:

1. The bot signs in with its token and sees only the channel that it was given. The token of another bot, whose digest a member took for a sign-in of their own, opens nothing.
2. Its connection is cut before an event arrives, after the event and before the answer, and after the answer was stored but before the bot hears of it. Each message has one answer in the database, and the library resumed its session.
3. Another gateway process takes over. Older messages get no second answer, and a new one is answered.
4. The bot gets a new token through another worker. The socket closes with 4004, a request gets 401, and no message arrives any more.

Needs Linux with user namespaces, Node 24, openssl, the compiled gateway and a pinned mongod:

```sh
npm ci --prefix tools/bot-it
mix deps.get --check-locked && MIX_ENV=dev mix compile
INTERCORD_TEST_MONGOD=/path/to/mongod cargo test --manifest-path services/storage-mongo/Cargo.toml \
  --test port -- --ignored --exact bot_client::answers_each_message_once_until_its_token_ends
```

`delivery.mjs` is no library but its socket alone. `bot_delivery::follows_the_rights_and_the_text_of_the_moment` starts it to see that nothing arrives from a channel or a thread that the bot may not read, and that a message which was edited before its delivery comes as it is then.

Ubuntu 24.04 needs `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` first. With `BOT_IT_LOG=/path/to/file` the events of the bot are written there. They hold no token.
