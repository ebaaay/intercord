# Bots

A bot is a member that is a program. Its token stands for it, in place of a person's sign-in. The storage worker makes bots, checks their tokens and limits what they see and do. **The gateway has no route for any of this yet.** This page is the contract between the two. How the worker stores bots, and what a backup, a restore and an older worker do to them, is in [its README](../services/storage-mongo/README.md#bots).

## The token

`icb1.<bot ID>.<secret>`: the secret is 43 characters of `A` to `Z`, `a` to `z`, `0` to `9`, `-` and `_`. The bot ID is the one in Discord's form, which no Discord account can have. The worker shows a token once, in the answer to `bot_create` or `bot_renew`.

- The gateway takes `Authorization: Bot <token>` and refuses every other form with 401 before it passes on, stores or logs anything. A real Discord token has another form.
- **The SHA-256 of the whole token, as 64 lowercase hex characters, is the `session` of every command.** There is no command to sign in and nothing to renew. The digest opens the same things as the token at the worker's port, so it belongs in no log either.
- `auth` says whose token it is: `{"ok":true,"member":"m_…","active":true,"revision":1,"expires":…,"sign_in":"<the digest>","bot":true}`. Without `bot` it is a person: a member who knows a token can take its digest for a sign-in of their own. The gateway must refuse that with 401 on the routes for bots. `expires` is 15 minutes away. Ask again before then, and never act on an older answer.

The worker looks at the token in the transaction of each command. After a removal, a kick, a ban or a new token, the next command with the old one gets `unauthorized`, on every worker and also after a restart. A message that the bot sends at that moment is either stored before the end or refused.

## What a bot can use

| Command | For a bot |
| --- | --- |
| `auth` | As above |
| `discord_guild` | The community as far as it may see it |
| `discord_messages` | A page of one of its channels |
| `discord_post` | A text message in one of its channels |

**To any other command its token is an unknown session, so the answer is `unauthorized`.** The gateway must therefore have its own list of the routes for bots and answer 403 for others itself. A library takes a 401 for the end of its token. `revoke` and `renew` do nothing to a bot. `channel_readers` and `voice_review` never count a bot as a reader, so they cannot decide what a bot's socket gets. Read the message with the bot's own `session` right before each delivery.

Its rights are those of its roles and of each channel's rules, and never more than the `permissions` and `channels` that the owner gave it. Administrator does not count. A channel that it was not given answers like one that does not exist. In an announcement channel nobody posts without `MANAGE_MESSAGES`, so a bot only reads there. During a timeout it reads and cannot post. As with people, a timeout has no effect on one whose role is an administrator. Slowmode, the limit of ten messages in ten seconds and automatic moderation count for it.

| What | A bot sees |
| --- | --- |
| Channels | Its own, and the categories they are in |
| Roles | All, each with only the rights that the bot itself was given |
| Members | Itself. `owner_id` names the owner. In messages it sees authors and who is mentioned |
| Rules of a channel | Those for roles and for itself |
| Stickers in a message | ID and name, as in `sticker_items`. It cannot fetch the picture |
| Files in a message | Name, type, size and address. It cannot fetch them |
| A poll | Its question, as the text of the message |
| Threads, forums, events, questions for new members, emoji, the audit log | Nothing |

## Commands

IDs of channels and messages in these two are those in Discord's form.

**`discord_messages`** has two new optional fields. `after` is a message ID. The answer has the oldest messages after that one, at most `limit`, and the newest of them first. So while a page is full, go on after its first message. The message may be deleted. One that never existed in the channel is `not_found`, and `0` is `invalid`. In Discord both read from the beginning, and libraries use `0` for that. With `before` as well, the answer leaves out what is not before that one. Discord takes only one of them. `limit` is at most 50 here and 100 in Discord.

`bots: true` adds `"bot": true` to every author and mentioned person who is or was a bot, also after its end. `discord_guild` takes it too, for its members. Without it there is no such field. Ask for it only once the gateway accepts it, because it checks the fields of a person strictly.

**`discord_post`**

| Field | Meaning |
| --- | --- |
| `session`, `channel` | As above |
| `content` | 1 to 2,000 characters |
| `nonce` | 1 to 25 characters without control characters |
| `replyTo` | Optional: the message that it answers |
| `mentionAuthor` | Optional, only with `replyTo`: whether that notifies the author. Discord does so without `allowed_mentions`. With `allowed_mentions` leave it out |
| `allowed_mentions` | Optional: whom the message may notify, in the form of [Discord's field](https://docs.discord.com/developers/resources/message#allowed-mentions-object), see below |

The answer is `{"ok":true,"message":{…},"replay":false}`. The message is as `discord_messages` gives it with `mentions`, `stickers` and `bots`.

**`allowed_mentions`** limits whom a text notifies, and gives nobody a right. A bot can so repeat a member's text and notify nobody, with `{"parse": []}`. Roles and everyone are never notified by a bot, whatever it says.

| Field | Meaning |
| --- | --- |
| Without `allowed_mentions` | All members whom the text names, and the roles and everyone if the author has the right |
| `parse` | A list of `users`, `roles` and `everyone`: all of that kind whom the text names |
| `users`, `roles` | At most 100 IDs each, as text: only these, if the text names them. Others are ignored |
| `replied_user` | `true` if an answer notifies its author. Without it or with `false` it does not. Without `replyTo` it does nothing |

What is missing or `null` inside the object allows nobody, so `{}` notifies nobody. The worker answers `invalid` if `parse` has `users` and the list `users` is not empty, and the same for `roles`. It also does so for another kind or field, for `null` in place of the object, and for `mentionAuthor: true` without `replied_user: true`. Discord's answer to these is 400, code 50035. The gateway passes the object on as it is, if `ping` has `"allowedMentions": 1`, except that IDs which are numbers become text first: Discord takes both, and discord.py sends numbers. A repeat with the same nonce gets the first message, whatever it allows. Automatic moderation counts every name in the text, also those that are not notified.

A second post of the same member in the same channel with the same nonce stores nothing. It gets the first message as it is now, with `"replay": true`, whatever its text is. Discord does that for a few minutes and only with `enforce_nonce`. Here it holds for good. So the gateway passes a nonce on only with `enforce_nonce: true`, and makes a random one otherwise.

| Error | When | In Discord |
| --- | --- | --- |
| `unauthorized` | No such token, or not any more. It can have `because` | 401 |
| `denied` | No such channel for this bot, or no right to post there | 404, code 10003, or 403, code 50013. The worker does not say which |
| `not_found` | The message of this nonce was deleted. It does not come back | 404, code 10008 |
| `invalid` | A wrong field, or an answer to a message that does not exist | 400, code 50035 |
| `rate_limited` | With `retryAfterMs`, and `slowmode` if that is the reason | 429, or code 20016 for slowmode |
| `blocked` | Automatic moderation, perhaps with a `message` | 400, code 200000 |
| `unavailable` | Nothing was stored | 503 |
| `unknown` | It may be stored. The same request with the same nonce tells | 503 |

Both members and bots can use these commands. A worker that has them, and the [owner's commands](../services/storage-mongo/README.md#bots) `bots`, `bot_create`, `bot_renew` and `bot_delete`, says `"bots": 1` in its answer to `ping`.

## What a socket has to do

- After `IDENTIFY` and `RESUME`, ask `auth`. Two sockets belong to the same bot if `member` is the same. After a new token, `sign_in` differs, and everything that was opened with the old one must end.
- Before each delivery, read with the bot's `session`. On `unauthorized`, close with 4004. On `denied`, deliver nothing.
- To find what a bot has missed, read `after` the last message that it got.

## Not there yet

- A bot cannot be mentioned by their ID in a text: `<@ID>` finds members by their Discord account only. A reply to a bot does mention it.
- A link in the text of a bot gets no card in this release. `embed_wanted`, `embed_set` and `embed_picture` are closed to bots, so the gateway must not ask for one after a bot's post.
- A bot cannot edit, delete, react, upload, or post stickers, embeds or polls.
- The member list of an older client shows a bot without a mark, like a person.
