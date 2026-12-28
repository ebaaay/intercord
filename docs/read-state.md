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
- With `unread: true`, the message becomes the first unread one. This can move the position back, so it is ignored if the channel changed after `revision`: a request that is sent again late does not undo what the member read on another device. A mark with `unread: false` from before the last mark-unread is ignored, even if another device has since read forward. The client uses the returned position for its unread marker.
- A request has 1 to 200 marks, one for each channel. A message whose content was deleted still has a stored number and can advance the position. A mark for a hidden, deleted or unknown channel, or for a message that never existed, is left out without an error, and the other marks still count.
- A member can change their state 20 times in ten seconds over all devices. After that the answer is 429. Clients should collect marks for a few seconds and vary the delay, since everyone watching a channel sees a new message at the same time.

On its first visit with read state, the client treats existing messages as read and sends their positions. Later messages appear as unread until the member reads them.

Closing the community keeps the sign-in and gives the client up to five seconds to send pending marks in order, including time spent waiting for its first read-state reply. A returning visit loads positions after the previous flush ends. Signing out, changing accounts, and closing the page stop any pending writes. After a 429 or 503, marks still appear immediately on this device and wait for the retry delay before being sent.

## Live notice

A client that wants to hear of changes from the member's other devices sends `{"op":"reads"}` on `/channels/live`. The host answers with the same frame, and sends it again each time another device changed something. The frame has no content. The client then reads its state again. A client that did not ask gets no such frame.

A notice reaches only devices on the same gateway. Clients therefore also read the state from time to time.

An unclear commit can trigger a notice before the new state is visible, so clients also reread it periodically. Repeated notices do not count as writes. If the worker disconnects before the gateway can confirm the member's identity, the gateway cannot send that notice.

## Leaving

Leaving, being kicked or being banned removes the positions in the same transaction. Someone who rejoins starts without any. A timeout keeps them and still allows reading and marking channels.

## Forum threads

Threads have no read state yet. A community can have any number of them, so they need a table of their own instead of a place in this list.
