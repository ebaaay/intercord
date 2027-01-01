# Intercord for Vencord

Before building, install the desktop WebSocket dependency in the Vencord checkout with `pnpm add -w -D ws@8.23.2 @types/ws@8.18.2`.

This workspace is licensed under the [GNU GPL version 3 or later](plugin/LICENSE) (`GPL-3.0-or-later`). Keep the license with the plugin when copying it into a Vencord checkout.

Copy the contents of [plugin](plugin) into a Vencord source checkout under `src/userplugins/intercord/`. For Discord desktop, run `pnpm build` and use Vencord's installer for your client. For Vesktop, run `pnpm build --standalone` and point its custom Vencord location at the resulting `dist` directory. For a browser extension, configure the operator first and run `pnpm buildWeb --standalone`. Enable **Intercord** under Vencord → Plugins and restart the client.

## Add a server

1. Open **Intercord** in the user settings, in the Vencord section, and choose **Add a server**. Once a server is in your sidebar, its right-click menu has **Add another Intercord server** too. Don't paste an Intercord invite in Discord's own **Join a Server**, because that sends it to Discord. Enter a name and a domain with an optional lowercase slug. `community.example` is a placeholder. Use the [Debian lab](../../deploy/README.md) to try `intercord.test/retro`.
2. Choose how many Discord servers or folders appear above your server. Zero places it at the top. Each folder counts once. Intercord servers keep their positions when Discord servers move, keep creation order for ties and appear at the end if the position exceeds the list length.
3. Optionally choose **Look up server** to see the advertised name, domain and operator origin. Lookup contacts the domain and its operator. They can see your IP address. Matching community IDs do not establish trust.
4. Choose **Add to sidebar**, then click the icon with the external arrow to open the community. Press Escape or select a Discord server to return. Right-click the server or open its header menu to edit it, move it or choose **Remove from sidebar**. **Invite to Server** creates an invite if you are signed in as a member and the host supports invites. Otherwise it copies the address, which grants no membership or posting rights.

Adding a server to the sidebar saves its address without contacting the host. Joining as a member is a separate step. The client keeps joined-community bookmarks per Discord account on this computer. It does not sync them between computers yet. The [account directory contract](../../docs/account-directory.md) describes how that would work. A directory never stores host credentials or grants membership. Opening a community fetches its directory and recent history.

## Browse channels and messages

- Expand or collapse categories and switch channels in the sidebar. Right-click a channel to pin it to the top of its category, mute it, mark it read or copy the community address. As a signed-in member on a host that supports read state, you can also mark channels as unread, and the host syncs read markers across your devices. The server menu can mark all channels read or hide muted channels. The plugin keeps mute preferences and the last channel on this device, and uses local read markers on older hosts.
- Toggle the member list from the channel header. Click a member, message author or avatar to see their roles. The highest hoisted role sets the member group. Color comes from the highest colored role. Right-click a member or author to show only their messages or copy their name or Intercord ID.
- On v10 channels, choose **Load older messages** above a full page to fetch up to 50 earlier messages. Live refreshes update the latest 50. Reopen the channel to fetch older pages again.
- Typing in search matches text and author names in the loaded messages and replaces any member filter. Use Ctrl+F or Cmd+F from the conversation.
- Desktop clients subscribe to live changes in the selected channel when supported. During an outage, on older hosts and in the browser, the plugin polls the visible channel about every four seconds. It refreshes roles and permissions every minute, after reconnecting and when the client becomes visible. The gateway checks each request independently.
- Open the server menu from its name or icon. **Edit sidebar shortcut** changes only your own sidebar. **Server Settings** appears for the community's owner and for members whose role has Administrator or Manage Server. It changes the name, the description and whether people need an invite. Members who may manage channels find **Channels** there, and can right-click a channel or category to edit, create or delete one. With Manage Roles as well, **Permissions** on the page of a channel says what each role and member may do there. You can only change permissions that you have there yourself. The same members can create a channel that is private from the start.
- On hosts with custom emoji, write `:name:` or use the emoji button of the message box. Members who may create or manage expressions find **Emoji** in Server Settings. Whoever may change a role can give it an icon on the **Roles** page. On hosts with stickers, the sticker button beside it sends one, and **Stickers** in Server Settings manages them. **Overview** has the banner for the top of the channel list. [How it works](../../docs/expressions.md#in-the-desktop-client).
- On hosts with onboarding, new members answer a few questions that decide which channels their list shows at first. **Channels & Roles** above the channels changes the answers and the list. Members who may manage the server and its roles set it up under **Onboarding** in Server Settings. [How it works](../../docs/onboarding.md#in-the-desktop-client).
- Right-click a member, a message or its author, or click a member and choose **Moderate**, to time out, kick or ban them, or to end or change a running timeout. Only what the community accepts from you for that person appears. Each action asks first, says what happens and takes an optional reason, which stays with the community. **Server Settings** has a **Bans** page to search and remove bans, for members whose role has Administrator or Ban Members.
- Right-click a message to copy text or its Intercord ID. Signed-in members post with the editor, as far as the community allows. In a [write-enabled desktop lab](../../deploy/README.md), guests use the editor to post up to 2,000 characters in text channels. Hover to reply or edit. While a signed-in member edits a message, new messages do not push it out of the list, unless more than 50 arrive between two refreshes. Right-click or open More for Delete. Holding Shift exposes Delete in the toolbar and skips confirmation when clicked. Everyone using the shared guest can edit or delete any guest post. Sample messages, announcement channels and channels where the guest lacks posting rights are read-only. Operators can [configure the lab policy](../../deploy/README.md#configure-retro-games-roles).

## Desktop and web access

Desktop builds read from public HTTPS hosts by default. Without signing in as a member, you can only send from the staged desktop lab, and only to `intercord.test`. Intercord uses Discord's channel list, header, message rows, menus and editor with Intercord actions. Messages go to the operator. Public browsing needs no sign-in. Communities with members use [member sign-in](#member-sign-in).

**Leave Server** is the last entry of the server menu, in red, and asks first. The owner doesn’t see it, because the owner has to transfer the community first. **Sign out** is on the **Intercord** page of the user settings, next to each community where this device is signed in, with the member and the operator.

The current owner finds **Transfer Ownership** in the menu of another member, when the authenticated ownership read proves that identity and names that member as a possible owner. The action needs a ticked box and a confirmation, then re-reads ownership before sending the current revision and host-provided target generation. Duplicate submissions are blocked. Stale, denied, revoked or uncertain responses never retry automatically; close the dialog and start again.

The receiving member has to agree first, with **Agree to become the owner** in the menu of the current owner. That records consent only for the current ownership revision and never transfers ownership. The entry goes away once they have agreed and comes back when the owner changes. The host has no request that would tell a member that they are being asked, so the owner has to tell them. Recipients never receive owner controls or candidate lists.

### Member sign-in

A desktop build trusts one sign-in service, run by the Intercord project. Its address is the constant in [signInOrigin.ts](plugin/signInOrigin.ts), set before building. **The project has not chosen the address yet, so ordinary builds have no member sign-in and say so.** No setting, host, metadata or renderer can supply one, and an invalid value counts as none.

1. The client looks up the domain you entered. The community's metadata must name the pinned service as `signIn.issuer`. If it names another or none, the client stops before contacting any sign-in service.
2. After you agree, a native dialog shows the community's operator and a one-time code. **Copy code and open browser** opens only the pinned service's `/pair` page. The page may ask for the code before or after you sign in with Discord.
3. If the browser signed in with a different Discord account than the app, a second native dialog shows both user IDs and asks before the community learns anything.
4. The client passes the signed proof to the community, with the signed name and picture ID if the service gives them. The community has them from then on, even if you don't join. Joining needs a separate confirmation.

| Who | What they learn |
| --- | --- |
| Sign-in service, run by the Intercord project | Your Discord sign-in and basic profile, your IP address, and which community you are signing in to |
| Community operator | Your Discord user ID, display name, user name and picture ID, a member ID for that community, your IP address and what you post. Never a Discord password or token |
| Other members of the community | Your Discord user ID, display name, user name and picture, and what you post where they can read |
| Discord | Its picture server sees your IP address and which members' pictures you load, as in Discord's own servers. The community does not learn who looks at a picture |

Connections go to port 443 with ordinary public certificate checks. If any address for a name is private or reserved, the client refuses the name. It connects only to the addresses it checked, follows no redirects, sends no cookies and ignores proxy settings. Replies have a size limit and five seconds.

**Known limit:** on networks that offer only IPv6 with NAT64, hosts and sign-in services without an IPv6 address are refused, because the translated addresses can also stand for private ones.

After a restart the client still has your sidebar servers, joined-community bookmarks and local read state. The community's credential, the pairing verifier and the proof are kept only in the memory of the native process. The one-time code is also shown in the dialog and copied to the clipboard. When pairing ends, the client clears the clipboard if it still holds the code. A clipboard history or an app that quits during pairing can keep it, but the code works once and for two minutes at most.

The client [renews the session](../../docs/host-membership-increment.md#session-renewal) before its 15 minutes are over, for up to seven days. Going to a Discord server or another community and back needs no new sign-in. The session ends here and at the community when you sign out, leave, remove the community from the sidebar, change or log out of the Discord account, reload Discord or close its window. If the community cannot be told, for example because Discord quit, its session ends within 15 minutes.

Unsent text stays in memory when a session ends or you leave the view, and comes back for the same Discord account and community. Attached files and reply targets do not. Signing out, leaving, removing the community and changing the account delete it.

**Known limit:** you have to sign in through the browser again after seven days, after reloading or restarting Discord, and after the community's server restarts. You do not join again.

To test a sign-in service before that, run `npm run build:test-client -- https://sign-in.example "$HOME/intercord-test-client"`, with the absolute path of a new folder outside the repository. It builds the committed plugin for Vesktop with that address in a copy, and refuses to run if the repository has one. It also makes an ordinary build and checks that it has no address and that everything in Discord's page is identical. The folder gets the files and `build.json` with the commits and SHA-256 sums. Nothing is installed. Each run downloads the pinned Vencord, its locked dependencies and `ws` into a temporary folder and checks their hashes, so a changed copy on this computer does not end up in the build.

The separately staged [membership lab](lab/labRoute.ts) has its own loopback route and cannot use this one. An ordinary build does not contain that route. The older guest lab is different: its branch for `intercord.test` in [native.ts](plugin/native.ts) is part of every build, but switched off. Only `tools/stage-lab.mjs` supplies the address and certificate it needs, and a build staged that way has no member sign-in.

### Vencord Web

Vencord Web has no host configured by default. To enable read-only access, set `webHost` in [webHost.ts](plugin/webHost.ts) to one trusted lowercase DNS name without a scheme, port or path before building. Discovery and all operator requests must use that same host. Web requests omit credentials and reject redirects.

The browser must trust the host’s certificate and allow cross-origin reads. The [sample gateway](../../services/elixir/gateway/lib/gateway/endpoint.ex) already sends `Access-Control-Allow-Origin: *` on GET requests for discovery, `/v1` routes, v10 guild snapshots and v10 channel history. The [sample Caddyfile](../../deploy/Caddyfile) proxies those responses without adding CORS headers. The desktop lab's IP and CA overrides do not apply.

Discord updates can break the plugin's component bindings. Run `npm run check:sidebar -- path/to/web.js path/to/sidebar-chunk.js` from the repository root to check the server list and the community sidebar without executing the supplied files. Discord loads the community sidebar from a separate script when a server opens. In the browser's network panel, it is the script that contains `renderGuildHeader`. Exit code 0 means both patches have one target and Discord's server view can load from Friends. Exit code 1 means a target is missing or duplicated, the community sidebar's marker points at another module, or one of Discord's loaders for its server view was not found. Exit code 2 means the result is inconclusive, for example because the second script was not supplied. The check only recognizes numbered webpack modules. It does not exercise the community view or its actions.

## Where client code lives

[Community.tsx](plugin/Community.tsx) keeps the session, directory polling, sidebar and the choice of view for each channel type. Each view has its own file. Put a new feature in its own file and add only the line that uses it here.

| File | Contents |
| --- | --- |
| [room.ts](plugin/room.ts) | Types shared by the channel views |
| [discordParts.ts](plugin/discordParts.ts) | Discord header, icons and class names used by more than one view |
| [Conversation.tsx](plugin/Conversation.tsx) | Text and announcement channels: header, search, message actions |
| [history.ts](plugin/history.ts) | Loading, live updates, sending, editing and deleting messages |
| [Transcript.tsx](plugin/Transcript.tsx) | Message list, scrolling and read tracking |
| [Composer.tsx](plugin/Composer.tsx) | Editor, replies, attachments and ownership prompts |
| [MessageAttachments.tsx](plugin/MessageAttachments.tsx), [picture.ts](plugin/picture.ts), [imagePreview.ts](plugin/imagePreview.ts) | Pictures and downloads in a message, loading a picture near the reader, and what may show |
| [ForumConversation.tsx](plugin/ForumConversation.tsx) | Thread list and new threads |
| [ForumThreadView.tsx](plugin/ForumThreadView.tsx) | One open thread |
| [TextChannel.tsx](plugin/TextChannel.tsx) | A text channel, or one of its threads in place of it |
| [ThreadList.tsx](plugin/ThreadList.tsx), [ThreadCreate.tsx](plugin/ThreadCreate.tsx) | The Threads button, its list, and the form for a new thread |
| [MessageThread.tsx](plugin/MessageThread.tsx) | The thread at the message that it started from |
| [ThreadConversation.tsx](plugin/ThreadConversation.tsx), [threadView.ts](plugin/threadView.ts) | One open thread of a text channel, and its loading, notices and replies |
| [ThreadMembers.tsx](plugin/ThreadMembers.tsx), [ThreadRemoval.tsx](plugin/ThreadRemoval.tsx), [threadMemberChanges.ts](plugin/threadMemberChanges.ts) | Who is in a private thread: list, invite, remove and leave |
| [threadRights.ts](plugin/threadRights.ts), [threadNews.ts](plugin/threadNews.ts) | Who is offered to start, answer, close and lock threads, and which private threads have something new |
| [threadClosing.ts](plugin/threadClosing.ts) | After how long a thread closes by itself: the choices, and reading again once that time has passed |
| [membershipThreads.ts](plugin/membershipThreads.ts) | The host's requests and answers about the members of a private thread |
| [rateLimit.ts](plugin/rateLimit.ts), [RateLimitNotice.tsx](plugin/RateLimitNotice.tsx) | Reading and showing the wait after a refused message |
| [LoadOlder.tsx](plugin/LoadOlder.tsx) | The button for older rows and its messages |
| [forumThreadPages.ts](plugin/forumThreadPages.ts) | Joining the pages of a thread |
| [Invites.tsx](plugin/Invites.tsx), [inviteActions.ts](plugin/inviteActions.ts) | Creating, listing and revoking invites |
| [membershipInvites.ts](plugin/membershipInvites.ts) | The host's invite requests and answers |
| [inviteCodes.ts](plugin/inviteCodes.ts), [inviteTarget.ts](plugin/inviteTarget.ts) | Pasted invites, whose codes wait in memory until the join and go only to their own community |
| [InviteWarning.tsx](plugin/InviteWarning.tsx) | The warning when a message contains an invite |
| [forumList.ts](plugin/forumList.ts) | Loading the thread list |
| [VoiceConversation.tsx](plugin/VoiceConversation.tsx) | Voice rooms |
| [voice.ts](plugin/voice.ts), [voiceCall.ts](plugin/voiceCall.ts) | The one voice call of this window |
| [voiceJoin.ts](plugin/voiceJoin.ts), [voiceReturn.ts](plugin/voiceReturn.ts), [voiceScreen.ts](plugin/voiceScreen.ts) | Joining beside Discord's own calls, the way back to the channel, and the texts |
| [VoicePanel.tsx](plugin/VoicePanel.tsx), [VoicePeople.tsx](plugin/VoicePeople.tsx) | The panel above Discord's account section, and who is in the call |
| [voiceDevices.ts](plugin/voiceDevices.ts) | Microphone, speaker and volume as chosen in Discord |
| [voiceEngine.ts](plugin/voiceEngine.ts), [voiceAudio.ts](plugin/voiceAudio.ts) | Microphone, audio connection, and joining again |
| [voiceBridge.ts](plugin/voiceBridge.ts), [voiceTransport.ts](plugin/voiceTransport.ts) | Main process: what the page may send for a call, and the socket with the member's sign-in |

Keep plugin files flat in `plugin/`. A `.ts` file that imports Vencord modules must be excluded in [tsconfig.json](../../tsconfig.json). `npm run typecheck:plugin` checks those files and all TSX against a pinned Vencord. UI tests load any plugin file with [pluginLoader.mjs](test/pluginLoader.mjs): it uses the test's stubs first and the real plugin files for everything else, except `./api`, which always comes from the test. Importing a name that a plugin file does not export fails the test.
