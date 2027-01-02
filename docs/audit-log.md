# Audit log

A host keeps what its moderators did for 45 days. Such a host has `"auditLog": {"version": 1}` in its community metadata. Whoever holds `VIEW_AUDIT_LOG` or `ADMINISTRATOR`, or owns the community, can read every entry, as in Discord also those about private channels. `can.viewAuditLog` in the [member directory](member-directory.md) says so, and the host checks it again for each page.

## Route

`GET /v1/communities/{id}/audit-log` returns the newest entries first.

| Query field | Meaning |
| --- | --- |
| `limit` | 1 to 50 entries, 50 without it |
| `before` | Only older entries than this ID, usually `next` of the page before |
| `actor` | Only what this member did |
| `action` | Only this action type |

```json
{
  "entries": [
    {
      "id": "1587722744440514712",
      "action_type": 24,
      "user_id": "m_…",
      "target_id": "m_…",
      "reason": "Spam",
      "changes": [
        {"key": "communication_disabled_until", "new_value": "2026-12-30T12:00:00Z"}
      ]
    }
  ],
  "next": "1587722744440514712"
}
```

`next` is null at the end. With `actor` or `action`, one answer looks at 500 entries at most, so it can be empty although `next` is set. An entry holds no message text, invite code or file name.

The answer is 400 for a query field that is unknown, repeated or badly formed, 403 without the right, and 404 from a host whose storage worker has no log.

## Entry

The names are those of [Discord's audit log](https://docs.discord.com/developers/resources/audit-log). The IDs are the host's own, as in its other routes.

| Field | Present | Meaning |
| --- | --- | --- |
| `id` | always | Decimal string. The upper bits are milliseconds since 2015, as in Discord's IDs |
| `action_type` | always | Discord's number. A client shows a type it does not know as "other" |
| `user_id` | always | The member who did it, or null for the host itself |
| `target_id` | always | The member, role, channel, invite, webhook, event, question or thread, or null. A bot is a member |
| `options` | if it has one | `channel_id`, and `count` as a decimal string |
| `reason` | if given | One line of 1 to 512 characters |
| `changes` | if any | 1 to 25 changes |
| `cut` | if true | Some changes, or the end of a long value, did not fit |

| `action_type` | Target |
| --- | --- |
| 1 | null: the community's settings, or its owner (`owner_id`) |
| 10, 11, 12, 16 | Channel made, changed, deleted, moved in the list |
| 13, 14, 15 | Channel whose rules were made, changed, removed |
| 20, 22, 23, 24 | Member kicked, banned, unbanned, timed out or not any more |
| 25 | Member who got or lost a role |
| 28 | Bot added. Its changes have the keys `name`, `permissions` and `channel_id`, the last one once for each channel |
| 30, 31, 32 | Role made, changed, deleted |
| 33 | null: a new order of roles |
| 40, 42 | Invite made, revoked |
| 50, 51, 52 | Webhook made, changed, deleted. The deletion of a channel ends its webhooks without an entry of their own |
| 60, 61, 62 | Custom emoji added, renamed, removed. The one change has the key `name` |
| 72 | Author of a message that someone else deleted |
| 74, 75 | Author of a message that was pinned, unpinned. The one change has the key `message_id`, which Discord has in `options` |
| 81, 82 | Bot that got a new token, that the owner removed. Discord calls it an integration. A kick or ban of a bot is 20 or 22 |
| 90, 91, 92 | Sticker added, changed, removed. The changes have the keys `name`, `description` and `tags` |
| 100, 101 | Scheduled event made, changed. Starting, ending and cancelling it are changes of `status` |
| 111 | Thread that was pinned, locked or archived, or not any more |
| 140, 141, 142 | Rule of automatic moderation made, changed, deleted. Its lists are in keys such as `$add_keyword_filter` and `$remove_keyword_filter` |
| 143 | Author of a text that automatic moderation refused. `user_id` is null, `reason` is the rule's name, and the text is not kept |
| 163, 164, 165 | Question for new members made, changed, deleted. Each answer that changed is a change with the key `options`, as one line with its title and channels |
| 166, 167 | [Onboarding](onboarding.md) saved for the first time, changed later. `default_channel_ids` has one change for each channel, with its name |

11 or 31 with a null target means that the owner replaced the whole list of channels or of roles.

## Change

`key` is always present, and `old_value`, `new_value` or both. A missing side means that there was no value. A value is a string of up to 256 characters, a whole number or a boolean.

Two fields are not Discord's. A client needs them to say what a change is about:

- **`target_id`** is the role, channel or member that has the value. It is there only when the entry's own `target_id` is null, because then the changes of one entry belong to several of them.
- **`about_id`** is the second half of a value that belongs to two things: with `allow` and `deny` the role or member that the channel's rule is for, and with `$add` and `$remove` the role. Discord has the first in `options.id`, and writes one entry for each rule. Here one entry holds all rules that one request changed.

These keys and values are not as in Discord. A route that promises Discord's format must translate them:

| Key | Here | In Discord |
| --- | --- | --- |
| `$add`, `$remove` | `new_value` is the role's name and `about_id` its ID | `new_value` is a list of `{id, name}` |
| `type` of a channel | `text`, `announcement`, `forum`, `voice` or `category` | A number |
| `color` | `#rrggbb`, missing without a color | A number |
| `position` of a role | Changes of 33, one for each role | No changes |
| `permissions`, `channel_id` of a new bot | The most that it may do, and a channel where | None |
| `available_tags` | The names in one string, with `(required)` and `(moderated)`. Both sides are equal if a tag was replaced by another of the same name | A list |
| `guidelines` | Text of a forum | `topic` |
| `synced` | Whether a channel follows its category's rules | None |
| `direct` | Whether anyone can join without an invite | None |
| `uses_left` | Of an invite when it was revoked | `uses` and `max_uses` |
| `token_renewed` | Of a webhook or bot that got a new token, always true. The token itself is never in the log | None |
| `pinned` on a thread | A boolean | The pinned bit of `flags` |

All other keys have Discord's name and type. A client shows a key that it does not know by its name, and does not refuse the entry.
