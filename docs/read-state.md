# Read state

A host keeps what each member has read, so that a second device and a restart show the same unread channels. A host that does this has `"readState": {"version": 1}` in its community metadata. Clients keep unread marks to themselves on a host without it.

Only the member can read or change their state. No route, notice or audit entry shows it to another member, a moderator or the owner. The operator can see it in the database.

## Routes

`GET /v1/communities/{id}/read-state` returns the state:

```json
{
  "revision": 7,
  "positions": [
    { "channel": "general", "message": "msg-41" },
    { "channel": "news", "message": null }
  ]
}
```

`message` is the newest message that was read. `null` means that none was. A channel without an entry was never opened. A channel is unread when its `latestMessageId` has a higher number than the position. Only text and announcement channels that the member can see now are listed.

`POST /v1/communities/{id}/read-state` changes positions and returns the new state:

```json
{
  "revision": 7,
  "marks": [
    { "channel": "general", "message": "msg-45", "unread": false },
    { "channel": "news", "message": "msg-3", "unread": true }
  ]
}
```

- `revision` is the state that this device last saw.
- With `unread: false`, everything up to the message is read. The position only moves forward, so a late mark from another device changes nothing.
- With `unread: true`, the message becomes the first unread one. This can move the position back, so it is ignored if the channel changed after `revision`: a request that is sent again late does not undo what the member read on another device. In the same way, a mark with `unread: false` from before someone marked the channel as unread is ignored.
- A request has 1 to 200 marks, one for each channel. A message whose content was deleted still has a stored number and can advance the position. A mark for a hidden, deleted or unknown channel, or for a message that never existed, is left out without an error, and the other marks still count.
- A member can change their state 20 times in ten seconds over all devices. After that the answer is 429. Clients should collect marks for a few seconds.

## Live notice

A client that wants to hear of changes from the member's other devices sends `{"op":"reads"}` on `/channels/live`. The host answers with the same frame, and sends it again one to two seconds after another device changed something. All changes in that time share one frame. The frame has no content. The client then reads its state again. A client that did not ask gets no such frame.

A notice reaches only devices on the same gateway. Clients therefore also read the state from time to time.

An unclear commit can trigger a notice before the new state is visible, so clients also reread it periodically. Repeated notices do not count as writes. If the worker disconnects before the gateway can confirm the member's identity, the gateway cannot send that notice.

## New messages

A host with `"unreadNotices": {"version": 1}` in its community metadata tells members which channels have new messages. A client asks for this once on each connection with `{"op":"unread"}` on `/channels/live`. There is no answer to that frame. After a new message the host sends

```json
{ "op": "unread", "channel": "news", "message": "msg-46" }
```

with the ID of the newest message, never its text or author. Before that, it checks in the database that each member may read the channel now. A member who may not hears nothing. The devices of the message's author and sockets that [follow the channel](server-design.md) hear nothing either.

A channel is checked at most once a second, and messages in that time are one notice. A notice can get lost, for example when the database is busy or the message came through another gateway. Clients therefore also read the directory again every 8 to 12 minutes.

## Mentions

A host with `"memberMentionCounts": {"version": 1}` also counts the unread messages that mention the member. A client asks with `GET /read-state?mentions=true` and with `"mentions": true` beside `marks`. Then either every position has `"mentions"`, from 0 to 100, or none has. 100 means 100 or more. With `{"op":"unread","mentions":true}` the notice of a new message gets `"mentions": n` if n of the announced messages mention the member.

The desktop client shows the numbers on the channel and on the community's icon. A number can be too small, never too large:

- An answer without numbers keeps the last ones. A number ends once the member has read past the position that it counts from, here or on another device.
- A notice does not add its number, because the last answer may already contain it. The client reads the channel, which checks the right to see it again, and counts the mentions on that page. It does not count edited messages, because the page does not say whether the edit added the mention.
- A lost channel, or a deleted newest message, takes the number away until the next answer. A host that stops counting takes all numbers away.

Everybody hears of a message at the same moment, and a member can write one a second. So a client waits up to three seconds at random, reads one page at a time, and leaves a channel alone for five to ten seconds after it. Notices that come in between add up. If a read fails, its notices wait for the next one, three times at most. It reads nothing for a notice without `mentions`, a muted channel or an open one, whose view reads anyway. A muted channel gets its number with the next read state. While the window is hidden, the client stops watching the open channel, so that the host announces its mentions too, and reads only if Discord would show or sound an alert.

The same page decides about an alert. Only messages after the last notice can alert, so an old unread mention does not come back when the new one is deleted. The first notice of a connection has none before it. It starts from the newest message that the directory had named five seconds earlier, because the notice of a newer one may still be on its way. There is none for a refused or muted channel, one's own message, a message that has been read or that already had its alert, or the channel that is open in a window with focus. The client gets no notice for the channel that it watches, so there it looks at its own pages. The alert uses Discord's own notification function with its tracking turned off, and follows Discord's settings for notifications and sounds, Do Not Disturb and streamer mode.

## Leaving

Leaving, being kicked or being banned removes the positions in the same transaction. Someone who rejoins starts without any. A timeout keeps them and still allows reading and marking channels.

## Forum threads

Threads have no read state yet. A community can have any number of them, so they need a table of their own instead of a place in this list.
