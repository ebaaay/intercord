# Custom emoji

The gateway serves the emoji of a community in the form of Discord's v10
[emoji routes](https://docs.discord.com/developers/resources/emoji). The storage
worker keeps them and [decides](../services/storage-mongo/README.md#custom-emoji)
who may see and change what. `{guild}` is `guildId` of `memberDiscordApi` in the
metadata, and every route needs a member's session.

| Route | Answer |
| --- | --- |
| `GET /api/v10/guilds/{guild}/emojis` | All emoji, the oldest first |
| `GET /api/v10/guilds/{guild}/emojis/{id}` | One emoji, or 404 with code 10014 |
| `GET /v1/communities/{community}/emojis/{id}` | The picture |

- **Fields** are Discord's. `roles` is always empty, `require_colons` and
  `available` are true and `managed` is false. `user` is who added the emoji, for
  members with `CREATE_GUILD_EXPRESSIONS` or `MANAGE_GUILD_EXPRESSIONS` who are
  not timed out, and missing for others. A client must expect both.
- **Pictures** are PNG or JPEG. The worker checks the session each time, so an ID
  gives nothing to anyone else. An unknown ID and one of another community both
  answer 404. The picture of an emoji never changes, so a client can keep it in
  memory by its ID. The answer itself is `no-store`.
