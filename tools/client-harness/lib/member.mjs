// An invented signed-in member and an invented forum, answered at the desktop bridge. The lab gateway
// has neither. Everything in the page is the plugin's own code, and nothing here tests a server.
export const memberId = "m_" + "H".repeat(43);
const other = "m_" + "R".repeat(43);
const time = "2026-01-02T03:04:05.000Z";

function thread(number) {
  return {
    id: "thread-" + number, channelId: "hardware", title: "Invented thread " + number, authorId: other, tags: [], starterId: `fmsg-${number}000`,
    pinned: false, locked: false, archived: false, visibility: "public", createdAt: time, activityAt: time
  };
}

// room is a channel of the lab that becomes a forum. push stores a reply by someone else and tells the client.
export function inventForum({room, threads, replies}) {
  const forum = new Map(Array.from({length: threads}, (_, index) => index + 1).map(number => {
    const message = (sequence, content) => ({id: `fmsg-${number}${String(sequence).padStart(3, "0")}`, authorId: other, content, createdAt: time});
    return [thread(number).id, {
      thread: thread(number), starter: message(0, "Starter of thread " + number), message,
      replies: Array.from({length: replies}, (_, index) => message(index + 1, `Invented reply ${index + 1}`))
    }];
  }));
  let notify = () => {};
  const notices = () => new Promise(resolve => { notify = resolve; });
  const active = () => ({state: "active", memberId});
  const add = (entry, content, authorId) => {
    const message = {...entry.message(entry.replies.length + 1, content), authorId};
    entry.replies.push(message);
    return message;
  };

  const extend = methods => ({
    async observe(_visit, _account, address) {
      const {name, domain, origin, id} = await methods.community(address);
      return {state: "ready", name, domain, origin, id, direct: true};
    },
    signIn: active, status: active,
    close() {}, account() {}, cancel() {}, ownership() {}, unwatchDirectory() {},
    async community(address) {
      const directory = await methods.community(address);
      const member = (id, name) => ({...directory.members[0], id, name});
      return {
        ...directory, memberId, members: [...directory.members, member(memberId, "Harness member"), member(other, "Another member")],
        channels: directory.channels.map(channel => channel.name === room
          ? {...channel, type: "forum", canPost: true, canModerate: true, forum: {guidelines: null, tags: []}} : channel)
      };
    },
    watchDirectory: notices, nextDirectoryUpdate: notices,
    forumList: () => ({threads: [...forum.values()].map(({thread, starter}) => ({thread, starter})), nextCursor: null}),
    forumThread(_address, _origin, _id, _channel, id, _visit, before) {
      const {thread, starter, replies} = forum.get(id);
      const end = before ? replies.findIndex(reply => reply.id === before) : replies.length;
      const messages = replies.slice(Math.max(0, end - 50), end);
      return {thread, starter, messages, nextCursor: end > 50 ? messages[0].id : null};
    },
    forumReply: (_address, _origin, _id, _channel, id, {content}) => ({message: add(forum.get(id), content, memberId)}),
    forumUpdate(_address, _origin, _id, _channel, id, {nonce: _nonce, ...changes}) {
      const entry = forum.get(id);
      entry.thread = {...entry.thread, ...changes};
      return {thread: entry.thread};
    }
  });
  return {
    extend,
    push(id, content) {
      add(forum.get(id), content, other);
      notify("update");
    }
  };
}
