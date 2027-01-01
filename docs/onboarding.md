# Onboarding

A community can ask new members a few questions, as in
[Discord](https://support.discord.com/hc/en-us/articles/11074987197975-Community-Onboarding-FAQ).
The answers decide which channels the member's list shows at first. They never
give a role or any other right. What a member may read is the same before and
after, and the rest of their channels belongs under "Browse Channels".

The gateway serves this on Discord's v10 routes, and the storage worker
[keeps and decides](../services/storage-mongo/README.md#onboarding) everything.
`{guild}` is `guildId` of `memberDiscordApi` in the community's metadata. Every
route needs a member's session. A host offers this with
`"memberOnboarding": {"version": 1}` in the metadata, always with
`memberDiscordApi`. [What the desktop client does](#in-the-desktop-client) is at the end.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/v10/guilds/{guild}/onboarding` | | The questions |
| `PUT /api/v10/guilds/{guild}/onboarding` | Up to 192 KiB | The questions as they are now |
| `GET /api/v10/guilds/{guild}/onboarding-responses` | | The member's own answers and channels |
| `PUT /api/v10/guilds/{guild}/onboarding-responses` | Up to 16 KiB | The same, as they are now |

## The questions

The object is Discord's
[guild onboarding](https://docs.discord.com/developers/resources/guild#guild-onboarding-object).
All IDs of channels are those of the guild snapshot.

| Field | Meaning |
| --- | --- |
| `enabled` | For whoever may change the questions, whether they are switched on. For others, whether they are in use now |
| `below_requirements` | Only for whoever may change them: too few channels are left, so they are not in use even if switched on. A client can tell from this field whether to offer the editor |
| `mode` | Always 0. Discord's mode 1, which also counts the channels of questions, is refused |
| `default_channel_ids` | The channels that every new member starts with |
| `prompts` | Up to 3 questions. `title` has up to 100 characters, and `type` is 0 or 1 |
| `prompts[].options` | 1 to 10 answers. `title` has up to 50 characters and `description` up to 100 or is null. `emoji` is missing if there is none |
| `prompts[].options[].role_ids` | Always empty |
| `intercord_revision` | Rises with every change |

- **Changing them** needs both `MANAGE_GUILD` and `MANAGE_ROLES`. As in Discord,
  each field of `PUT` may be left out, which leaves it as it is. A question needs
  every field of Discord's except `id`, and an answer needs `title` and at least
  one channel. The emoji of an answer is given as `emoji_id` and `emoji_name`.
  Anything else in the body is refused with 400 and never ignored.
- **IDs.** A known `id` changes that question or answer. Another one, or none, makes a
  new one, and the host chooses its ID. A question with the same content as one that
  the body does not name keeps its ID. So a save that is sent again after a lost
  answer changes nothing. With `intercord_revision` the second one gets 409 if the
  first was saved, so read again.
- **Two editors.** With `intercord_revision` in the body, a save from an old page is
  refused with 409. Without it the last one wins, as in Discord.
- **Switching it on** needs Discord's numbers: at least 7 channels to start with,
  where `@everyone` can write in at least 5. Only text channels and forums count as
  writable, because members without `MANAGE_MESSAGES` cannot write in an
  announcement channel here.
- **Channels** have to be visible to `@everyone` and to the editor. Categories
  cannot be chosen. A channel that is hidden or deleted later is left out. If fewer
  than 7 or 5 remain, nobody is asked and every list shows everything, until there
  are enough again. A save stores what the editor sent, so a channel that was left
  out when they read is gone from the questions after it.
- **Who sees them.** Members get them only while they are in use, without answers
  that have no channel left. All numbers are counted among the channels that the
  reader sees. So if one of exactly 7 channels is hidden from a single member, that
  member finds onboarding switched off, and nothing tells them that there is a seventh.

## A member's own answers

Discord has such a route for its own apps and does not document it. This one has
the same path and its own body.

```json
{
  "guild_id": "1152921504606846976",
  "intercord_id": "m_…",
  "enabled": true,
  "pending": false,
  "onboarding_responses": ["1585000000000000000"],
  "added_channel_ids": ["1152921504606846977"],
  "removed_channel_ids": [],
  "show_all_channels": false,
  "channel_ids": ["1152921504606846977", "1152921504606846978"],
  "revision": 1,
  "onboarding_revision": 4
}
```

- **`pending`** is true for a member who joined while the questions were switched on
  and has not answered. Only they are asked. Members from before are not, and they can
  answer by themselves at any time.
- **`channel_ids`** is what the list shows, in the order of the channels: those
  that everybody starts with, those of the answers and the added ones, without the
  removed ones. Null means every channel. That is so without questions, before a
  member from earlier has answered, and with `show_all_channels`.
- **`PUT`** takes exactly the six fields from `onboarding_responses` to
  `show_all_channels`, `revision` and `onboarding_revision`, as they should be. The two
  revisions are those that were read. If one is old, the answer is 409 and the client
  reads both objects again. Sending the same again changes nothing.
- **An answer** has to be one that the member is offered. A question with
  `single_select` takes one at most. One that is `required` and `in_onboarding`
  needs one. Members who have answered and only change their channels are not held up
  by a question that came later or now takes fewer answers.
- **A channel that a member sees only through a role** is not in `channel_ids` until
  they add it, also if they get the role later. Discord's answers also name channels and
  roles [separately](https://docs.discord.com/developers/resources/guild#guild-onboarding-object-prompt-option-structure),
  and in [a report from 2023](https://support.discord.com/hc/en-us/community/posts/13561925167639-Discord-Channels-Roles-Onboarding-in-regards-to-private-categories)
  moderators with the right role had to add their private channels themselves.
- **A channel** that the member cannot see is refused exactly as one that does
  not exist. One that is hidden later is left out, and is back when they see it again,
  unless they have saved in between. The same goes for an answer without a visible channel.
- It works during a timeout too, so that nobody is stuck in the questions.

## Errors

They have Discord's body. 400 has code 50035, 350000 for switching on with too few
channels, or 350001 for a change that would leave too few. 403 has 50013, 404 has
10004 for another guild, 409 has 0, and 413 has 40005. 429 says when to come back.
After 503 a change may have been saved, so read again.

## Who learns what

- **Only the member gets their answers.** No route shows them to an owner or a
  moderator, and they are not in the audit log. Whoever runs the host can read them in
  the database and in a backup.
- The host keeps the chosen answers, the added and removed channels and whether
  everything is shown. Leaving, a kick and a ban delete them in the same transaction,
  without a trace. A backup from before still has them. Whoever comes back is asked again.
- A change of the questions tells other members with the notice that channels and
  roles already use, which names nothing. A member's answer tells nobody, also not
  their other devices. Those see it when they read again.
- The audit log has Discord's entries for the questions: 163, 164 and 165 for one that
  was made, changed or deleted, 166 for the first save and 167 for later ones.

## Different from Discord

No roles from answers, at most 3 questions with 10 answers each, no mode 1 and no
server guide. A reason in `X-Audit-Log-Reason` is not kept.

## In the desktop client

- **When.** Only with `memberDiscordApi`, `memberOnboarding` and `memberDirectory` in
  the metadata. Without them nothing changes.
- **Numbers of channels.** The directory of members has only the host's own IDs. The
  client makes the number of each channel as the host does, so this may not change:
  the first 8 bytes of the SHA-256 of the JSON array
  `["intercord-id-v1", origin, community, "channel", id]`, without spaces, as a
  big-endian number, shifted right by 4, plus 1. `guildId` is made in the same way, with
  `"community"` and the community's ID. If it is another number, the client offers no
  onboarding and shows every channel.
- **After joining** a member with `pending` gets the questions with `in_onboarding`,
  one after the other, and then the channels that their answers open. Nothing is sent
  before **Finish**. They can go back, or skip everything for now. Then they see the
  default channels, and the entry above the channels opens **Browse Channels**. There they
  can open every channel that they may read, and **Continue** leads back to where they
  left. The switches stay locked until then, because a change would count as the answer.
  Answers that were not sent are kept until the app restarts or the member joins again.
  If a question is required, they are asked again each time they open the community.
  Otherwise only after a restart of the app. The host does not keep anybody out.
- **A slow host.** If it does not answer within two seconds, the community opens with
  every channel. Questions that arrive later wait if the member has chosen a channel
  meanwhile, or clicked or typed in the open one.
- **Nothing to ask.** If no question has `in_onboarding`, the client answers once by
  itself, with nothing chosen.
- **The channel list** has the channels of `channel_ids`. Another channel is there
  while it is open, has an unread mention, a new message in a private thread of the
  member, or their call. As in Discord, only a mention marks the community as unread
  for a channel outside the list, and whoever makes a channel has it in their list, once
  they have answered. An empty category is left out.
- **Channels & Roles** above the channels has Discord's two tabs. **Customize** changes
  answers, also to questions that are not asked after joining. **Browse Channels** has
  a switch for each channel, for a whole category and for all. Each change counts at
  once. **Follow Category** covers the channels that are in it at that moment, because
  the host keeps only channels. Members from before keep every channel until they
  change one. If a required question is open, they answer it first.
- **Onboarding** in Server Settings needs `manageCommunity` and `editRoles` of the
  directory. The page counts the missing default channels. It can't know which ones
  `@everyone` sees or writes in, so the host may still refuse, and the page then says
  what to check. What somebody else saves meanwhile is merged with the changes on the
  page, lists of channels one by one. Of the questions only one version can stay, and
  the page says so.
- **Reading again.** After each notice and own change, when a channel appears or goes,
  and when the window is shown again. Changes go one after the other. After a 409 the
  client reads again and makes the same change once more, on what was answered elsewhere.
- **Not there:** following a category with its later channels, a mark for new
  channels, pictures in answers other than emoji, and the channel list beside the
  questions while somebody answers.
