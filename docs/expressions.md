# Custom emoji, stickers, role icons and the banner

## Emoji

The gateway serves the emoji of a community in the form of Discord's v10
[emoji routes](https://docs.discord.com/developers/resources/emoji). The storage
worker keeps them and [decides](../services/storage-mongo/README.md#custom-emoji)
who may see and change what. `{guild}` is `guildId` of `memberDiscordApi` in the
metadata, and every route needs a member's session.

| Route | Answer |
| --- | --- |
| `GET /api/v10/guilds/{guild}/emojis` | All emoji, the oldest first |
| `GET /api/v10/guilds/{guild}/emojis/{id}` | One emoji, or 404 with code 10014 |
| `POST /api/v10/guilds/{guild}/emojis` with `name` and `image` | 201 and the emoji |
| `PATCH /api/v10/guilds/{guild}/emojis/{id}` with `name` | The emoji |
| `DELETE /api/v10/guilds/{guild}/emojis/{id}` | 204 |
| `GET /v1/communities/{community}/emojis/{id}` | The picture |

- **Fields** are Discord's. `roles` is always empty, `require_colons` and
  `available` are true and `managed` is false. `user` is who added the emoji, for
  members with `CREATE_GUILD_EXPRESSIONS` or `MANAGE_GUILD_EXPRESSIONS` who are
  not timed out, and missing for others. A client must expect both.
- **Pictures** are PNG or JPEG. The worker checks the session each time, so an ID
  gives nothing to anyone else. An unknown ID and one of another community both
  answer 404. The picture of an emoji never changes, so a client can keep it in
  memory by its ID. The answer itself is `no-store`.
- **Uploads** are Discord's `data:image/png;base64,…` text with a PNG, JPEG or
  WebP of at most 256 KiB. The gateway asks the worker for the right first. Only
  then does it read the request and send the picture to the
  [thumbnail service](../services/media/README.md), which makes a new one of at
  most 128 by 128 pixels. Only that is stored, and the worker checks the right
  again. Animated pictures are refused, because the service makes still ones.
- **Errors** have Discord's body: 400 with code 50035 for a field or a picture
  that is not accepted, 400 with 30008 for the 51st emoji, 403 with 50013 without
  the right, 404 with 10014 for an unknown emoji, and 413 with 40005 for a
  request above 512 KiB. 429 says when to come back. After 503 the change may
  have been made, so read the list before trying again.
- **Different from Discord.** `roles` can only be empty. A rename needs `name`. A
  reason in `X-Audit-Log-Reason` is not kept.
- **Changes** reach other members as the notice that channels and roles already
  use. It names nothing, and the client reads the list again.
- **Metadata.** `memberEmoji` has `version` 1 if the storage worker can do all
  this. `change` says whether pictures can be added now, which needs a thumbnail
  service that makes them that small. The gateway asks it at the start, and again
  every few minutes until it can.

## Role icons

A role can have a picture or one Unicode emoji, never both. The storage worker
[keeps it](../services/storage-mongo/README.md#the-icon-of-a-role).

- Roles have `icon`, the hash of the picture, and `unicode_emoji` in
  `GET /api/v10/guilds/{guild}`, as in Discord, and `icon` and `emoji` in the
  [member directory](member-directory.md).
- `GET /v1/communities/{community}/role-icons/{role}/{hash}` answers with the
  picture, under the same rules as that of an emoji. `{role}` is the ID from the
  directory, `intercord_id` in Discord's form. A hash that is not the one of the
  role's present icon answers 404, as an unknown role does.
- `PATCH /api/v10/guilds/{guild}/roles/{role}` changes the icon, with the role's
  ID in Discord's form. `icon` is an upload as for an emoji, or null.
  `unicode_emoji` is an emoji, or null. A new one of either kind replaces the
  other. Null removes only its own kind. The answer is the role. Any other field
  is refused with 400, because names, colors and permissions are changed through
  the routes of the roles page.
- Whoever may rename the role can change its icon, as the worker decides, before
  and after the picture is cleaned. An unknown role answers 404 with code 10011.
- `memberRoleIcons` in the metadata has the same form as `memberEmoji`.

## Stickers

A community has up to five stickers, which are still pictures. The routes are those
of Discord for [stickers](https://docs.discord.com/developers/resources/sticker), with
the rights, the order of the checks, the notice and the answers of emoji.

| Route | Answer |
| --- | --- |
| `GET /api/v10/guilds/{guild}/stickers` | All stickers, the oldest first |
| `GET /api/v10/guilds/{guild}/stickers/{id}` | One sticker, or 404 with code 10060 |
| `POST /api/v10/guilds/{guild}/stickers`, a `multipart/form-data` with `name`, `tags`, `file` and perhaps `description` | 201 and the sticker |
| `PATCH /api/v10/guilds/{guild}/stickers/{id}` with any of `name`, `tags` and `description` | The sticker |
| `DELETE /api/v10/guilds/{guild}/stickers/{id}` | 204 |
| `GET /v1/communities/{community}/stickers/{id}` | The picture, as that of an emoji |

- **Fields** are Discord's. `type` is 2, `format_type` is always 1 and `available` true.
  `name` has 2 to 30 characters, `tags` 1 to 200 and `description` 2 to 100. An empty
  description counts as none, which is null. `user` is there under the rule of emoji.
- **The file** is a PNG, JPEG or WebP of at most 512 KiB. What is kept is a new picture
  of at most 320 by 320 pixels, PNG or JPEG. A JPEG has `format_type` 1 too, because
  Discord has no number for it, so read the type from the answer with the picture.
- **Errors** are those of emoji, with code 30039 for the sixth sticker, 10060 for an
  unknown one and 413 above 720 KiB for the whole request.
- **Different from Discord.** Animated pictures, GIF and Lottie are refused, and JPEG
  and WebP are accepted. `description` may be missing. A reason in `X-Audit-Log-Reason`
  is not kept. `GET /api/v10/guilds/{guild}` has no `stickers`, so a client asks for
  the list.
- `memberStickers` in the metadata has the same form as `memberEmoji`.

### In messages

With `memberMessageStickers` in the metadata, a message in a text or announcement
channel can have one to three different stickers of this community. Whoever may post
there may send them.

- `POST` on `/v1/communities/{community}/channels/{channel}/messages` takes `stickers`, a
  list of IDs. `content` may then be empty. The answer has `stickers`, each with `id`
  and `name`. A sticker that is not here any more is a 422. The same `nonce` with the same
  content and stickers returns the first message, and with others it is a 409.
- **Reading.** A client asks with `with=stickers` on the messages and on `pins`
  (there before `before`), and with `"with": ["stickers"]` in the body of a search or an
  edit. Then such a message has `stickers`, and `content` is empty if it has no text.
  Anyone else gets `:name:` for each sticker as the content of a message without a
  text, and no new field. An edit without `with` cannot leave the text empty.
- `GET /api/v10/channels/{channel}/messages` has `sticker_items` with `id`, `name` and
  `format_type`, as in Discord, and then `content` can be empty.
- An edit changes the text and never the stickers. A change of a sticker leaves
  messages as they are: the name stays, and the picture of a removed one is a 404,
  so show `:name:` instead.
- A name mentions nobody and is not checked by automatic moderation, because the
  sender did not write it. The search finds a message without a text by the names.

## The banner

- `PATCH /api/v10/guilds/{guild}` with `banner`, an upload as for an emoji of at most
  512 KiB, or null to remove it. It needs `MANAGE_GUILD`, before and after the picture
  is made. Any other field is refused with 400, because the name, the description
  and the picture beside the name have [routes of their own](server-design.md).
- The answer has `id`, `name`, `description`, `icon` (null), `banner` and `intercord_id`.
- What is kept has at most 512 by 512 pixels and the shape of the upload. Clients
  show it about 240 pixels wide.
- `banner`, its hash or null, is in `GET /api/v10/guilds/{guild}` and in the head of the
  [member directory](member-directory.md).
- `GET /v1/communities/{community}/banner/{hash}` answers members with the picture. Any
  hash but the present one is a 404. Unlike the picture beside the name, strangers
  do not get it.
- `memberBanner` in the metadata has the same form as `memberEmoji`. Boosts are not
  needed.

## What the host keeps

Of each upload only the new picture, without metadata such as the place where a photo
was taken, its SHA-256 and who added or changed it. The banner's SHA-256 before and
after a change, and the names, tags and descriptions of stickers, stay in the audit
rows. A removed picture is deleted from the community at once. Backups made before
that still have it. Everything here stays when the member who added it leaves.

## In the desktop client

- **When.** Only with `memberDiscordApi`, `memberMentions` and the capability of each
  part in the metadata. Without them nothing changes.
- **Messages** hold `<:name:id>`. An emoji in the community's list is drawn, large
  in a message of at most 30 emoji and nothing else. Any other one shows `:name:`,
  and its ID is not asked for. Nothing is loaded from Discord.
- **Writing.** The message box shows `:name:` and sends the ID. A later emoji with
  the same name is `:name~1:`, as in Discord, and so is one whose name a Unicode
  emoji has.
- **Pictures** load once they are on the screen, through the main process and with
  the member's session. At most four load at once and, after the first eight, about
  seven a second, because a host allows each client about 20 requests a second for
  everything together. After a 429 all of them wait for the time that it names.
  The app takes only a still PNG or JPEG of at most 256 KiB and 512 pixels, a
  sticker of at most 512 KiB and 320 pixels and a banner of at most 512 KiB, and an
  icon or a banner only if it has the hash in its name. Pictures stay in memory by
  their ID or hash, at most about 12 MiB, until the community is closed or the sign-in or
  account changes.
- **Stickers in messages** are 160 pixels large, as in Discord, with the name as a
  tooltip and name and description for a screen reader. Pins and search results show
  them too, and a quote without a text says that there is one. A sticker that is not
  in the community's list shows `:name:`, and its ID is not asked for. So does one
  whose picture does not come. Nothing moves, because every sticker is a still picture.
- **Sending.** A button beside the one for emoji opens the stickers of the community,
  with a search over names, related emoji and descriptions. One alone is sent at once.
  Beside a text, a file or a wait for slowmode it stays above the message box until
  the message is sent. One message has one sticker, as in Discord's app, and the client
  shows up to three from others. After a lost answer **Retry** sends the same message
  with the same `nonce`. If the sticker was deleted meanwhile, the client says so and
  keeps the text.
- **The Stickers page** of the server settings works like the Emoji page. A dialog
  takes the picture, the name, the related emoji and the description, and keeps them
  if the host refuses. The related emoji is stored by its name, as Discord's app does.
- **The banner** stands at the top of the channel list, 130 pixels high and under the
  community's name, and goes up with the list. Whoever may change the settings chooses
  it on the Overview page. The middle of the picture in the shape 16:9 is sent after
  **Save**, as a JPEG if a PNG would be too large. The last one who saves wins, and the
  page says if somebody else changed it meanwhile. The old banner stays until the
  picture of the new one is here.
- **The lists** of emoji and stickers are read at the start, after each notice and
  own change, when the window is shown again, and after an unclear answer.
- **The icon of a role** stands beside names in messages, that of the member's
  highest role with one, and at the role's heading in the member list if the role
  is shown as its own group. **Save** on the Roles page sends the other changes
  first and then the icon. If only the first part succeeds, the page says so and
  the icon stays unsaved.
- **Uploads** are drawn again before they leave the computer: emoji and icons at 128
  pixels or less, stickers at 320 and the banner at 512.
- **Not there:** animated emoji and stickers, suggestions of stickers while writing,
  Discord's window with the details of a sticker after a click, stickers in threads
  and forums, which the host does not take, custom emoji as reactions, which the
  host does not take, emoji of other communities, and custom emoji in the text boxes
  of forums.
