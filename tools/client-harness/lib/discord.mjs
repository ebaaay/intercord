// An invented Discord account with one invented guild. Nothing here came from a real session.
import {constants, createDeflate} from "node:zlib";

export const account = {
  id: "111111111111111111", username: "harness-user", email: "harness@example.test",
  token: "harness.invented.token-0000000000", cookie: "harness-invented-cookie-0000000000"
};
export const guild = {id: "222222222222222222", name: "Invented Guild"};
export const channel = {id: "333333333333333333", name: "invented-channel"};

const user = {
  id: account.id, username: account.username, global_name: "Harness", discriminator: "0", avatar: null, email: account.email,
  verified: true, flags: 0, purchased_flags: 0, premium_type: 0, premium: false, mfa_enabled: false, phone: null, bot: false,
  bio: "", pronouns: "", nsfw_allowed: false, mobile: false, desktop: true, accent_color: null, banner: null,
  avatar_decoration_data: null, clan: null, primary_guild: null
};
const joined = "2024-01-01T00:00:00.000Z";
// Give the return scenario a real Discord transcript with room to scroll in both directions.
const messages = Array.from({length: 50}, (_, index) => ({
  id: String((BigInt(Date.parse(joined) - 1420070400000 + index * 1000)) << 22n),
  channel_id: channel.id, author: user, content: "Invented Discord message " + (index + 1),
  timestamp: new Date(Date.parse(joined) + index * 1000).toISOString(),
  edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [],
  attachments: [], embeds: [], pinned: false, type: 0, flags: 0
})).reverse();
// View channels, send messages and read history.
const permissions = String(1n << 10n | 1n << 11n | 1n << 16n);
// A thread the account has joined, so Discord lists it under its channel.
export const thread = {
  id: "333333333333333335", type: 11, name: "invented-thread", guild_id: guild.id, parent_id: channel.id, owner_id: account.id,
  last_message_id: null, message_count: 0, member_count: 1, total_message_sent: 0, rate_limit_per_user: 0, flags: 0,
  thread_metadata: {archived: false, auto_archive_duration: 10080, archive_timestamp: new Date().toISOString(), locked: false},
  member: {id: "333333333333333335", user_id: account.id, join_timestamp: joined, flags: 1, muted: false, mute_config: null},
  member_ids_preview: [account.id]
};
const guildRecord = {
  id: guild.id, data_mode: "full", member_count: 1, joined_at: joined, large: false, lazy: true, premium_subscription_count: 0,
  properties: {
    id: guild.id, name: guild.name, icon: null, owner_id: "444444444444444444", features: [], description: null, splash: null,
    banner: null, home_header: null, discovery_splash: null, default_message_notifications: 0, explicit_content_filter: 0,
    mfa_level: 0, verification_level: 0, nsfw: false, nsfw_level: 0, premium_tier: 0, premium_progress_bar_enabled: false,
    preferred_locale: "en-US", system_channel_id: null, system_channel_flags: 0, rules_channel_id: null,
    public_updates_channel_id: null, safety_alerts_channel_id: null, afk_channel_id: null, afk_timeout: 300,
    vanity_url_code: null, application_id: null, max_members: 500000, max_stage_video_channel_users: 50,
    max_video_channel_users: 25, hub_type: null, latest_onboarding_question_id: null, incidents_data: null, clan: null
  },
  channels: [{
    id: channel.id, type: 0, name: channel.name, position: 0, parent_id: null, topic: null, nsfw: false, last_message_id: messages[0].id,
    permission_overwrites: [], rate_limit_per_user: 0, flags: 0
  }],
  roles: [{
    id: guild.id, name: "@everyone", permissions, position: 0, color: 0,
    colors: {primary_color: 0, secondary_color: null, tertiary_color: null}, hoist: false, managed: false, mentionable: false,
    icon: null, unicode_emoji: null, flags: 0
  }],
  emojis: [], stickers: [], threads: [thread], stage_instances: [], guild_scheduled_events: [], soundboard_sounds: [],
  voice_states: [], presences: [], members: [], activity_instances: [], embedded_activities: [], version: 1
};
// UserContentSettings.dismissed_contents in Discord's settings message, with every bit set. Without it
// Discord opens feature promotions at random moments, and an open dialog rightly takes Escape.
const dismissed = Buffer.alloc(100, 0xff);
const inlineAttachmentMedia = Buffer.from([0x32, 4, 0x4a, 2, 0x08, 1]);
const settings = Buffer.concat([Buffer.from([0x22, dismissed.length + 2, 0x0a, dismissed.length]), dismissed, inlineAttachmentMedia]).toString("base64");
const ready = {
  v: 9, user, users: [user], sessions: [], session_type: "normal", session_id: "harness", auth_session_id_hash: "harness",
  static_client_session_id: "harness", resume_gateway_url: "wss://gateway.discord.gg", analytics_token: "harness",
  guilds: [guildRecord],
  merged_members: [[{
    user_id: account.id, roles: [], nick: null, joined_at: joined, deaf: false, mute: false, flags: 0, avatar: null, banner: null,
    communication_disabled_until: null, pending: false, premium_since: null
  }]],
  guild_join_requests: [], private_channels: [], relationships: [], presences: [], game_relationships: [],
  read_state: {version: 1, partial: false, entries: [{id: channel.id, last_message_id: messages[0].id, mention_count: 0}]},
  user_guild_settings: {version: 1, partial: false, entries: []},
  user_settings_proto: settings, connected_accounts: [], consents: {personalization: {consented: false}}, country_code: "US",
  experiments: [], guild_experiments: [], apex_experiments: {assignments: []}, geo_ordered_rtc_regions: [],
  friend_suggestion_count: 0, tutorial: null, notes: {}, api_code_version: 1, explicit_content_scan_version: 2,
  notification_settings: {flags: 0}, lobbies: [], broadcaster_user_ids: [], _trace: []
};
const supplemental = {
  merged_presences: {guilds: [[]], friends: []}, merged_members: [[]], lazy_private_channels: [], disclose: [], game_invites: [],
  guilds: [{id: guild.id, voice_states: [], embedded_activities: [], activity_instances: []}]
};

// Unknown endpoints get Discord's own 404 shape. The client treats that as missing data.
// One transparent pixel stands for every member picture.
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");

export function answerApi(method, path) {
  const json = (status, value) => ({status, contentType: "application/json", body: JSON.stringify(value)});
  // Without this record the client treats the open channel as deleted and leaves it.
  if (method === "GET" && path.endsWith("/channels/" + channel.id)) return json(200, {...guildRecord.channels[0], guild_id: guild.id});
  if (method === "GET" && path.endsWith("/channels/" + thread.id)) return json(200, thread);
  if (method === "GET" && path.endsWith("/channels/" + channel.id + "/messages")) return json(200, messages);
  if (method === "GET" && /\/channels\/\d+\/messages$/.test(path)) return json(200, []);
  if (method === "GET" && /^\/avatars\/\d+\/\w+\.png$/.test(path)) return {status: 200, contentType: "image/png", body: pixel};
  if (method === "POST" && /\/(?:science|metrics(?:\/v2)?)$/.test(path)) return {status: 204};
  return json(404, {message: "404: Not Found", code: 0});
}

export function isGateway(address) {
  const {hostname} = new URL(address);
  return /^gateway(?:-[\w-]+)?\.discord\.gg$/.test(hostname);
}

// sent collects every frame the client sends, so scenarios can search them for operator data.
export function serveGateway(socket, sent, fail, activity = () => {}) {
  const query = new URL(socket.url()).searchParams;
  const compression = query.get("compress");
  if (query.get("encoding") !== "json" || (compression && compression !== "zlib-stream")) {
    fail(`Unsupported Gateway format ${query}`);
    return socket.close();
  }
  const deflate = compression ? createDeflate() : undefined;
  const chunks = [];
  deflate?.on("data", chunk => chunks.push(chunk));
  let queue = Promise.resolve();
  let sequence = 0;
  function send(op, d, t = null) {
    const text = JSON.stringify({op, d, t, s: t ? ++sequence : null});
    if (!deflate) return socket.send(text);
    queue = queue.then(() => new Promise(resolve => {
      deflate.write(text);
      deflate.flush(constants.Z_SYNC_FLUSH, () => {
        socket.send(Buffer.concat(chunks.splice(0)));
        resolve();
      });
    }));
  }
  socket.onMessage(data => {
    const text = data.toString();
    sent.push(text);
    activity();
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      // A binary frame could hide operator data from the leak check.
      return fail("Unreadable Gateway frame");
    }
    if (frame.op === 1) send(11, null);
    if (frame.op === 2) {
      send(0, ready, "READY");
      send(0, supplemental, "READY_SUPPLEMENTAL");
    }
  });
  send(10, {heartbeat_interval: 41250, _trace: []});
}
