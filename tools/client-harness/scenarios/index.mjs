// Every scenario file must be listed here. CI runs the required scenarios.
export const required = [
  "open-community",
  "switch-channels",
  "native-rows",
  "name-colors",
  "hover-and-menus",
  "menu-after-thread",
  "send-reply-edit-delete",
  "lost-acknowledgement",
  "second-client-post",
  "idle-requests",
  "escape-returns",
  "open-from-friends",
  "read-only-channel",
  "no-data-crosses",
  "web-live",
  "two-hosts",
  "channel-list-scroll",
  "forum-scroll",
  "accessibility",
  "keyboard-only",
  "discord-return",
  "vencord-web"
];

// These assertions currently expose client faults. Run them with --diagnostics or --only.
export const diagnostics = [];
