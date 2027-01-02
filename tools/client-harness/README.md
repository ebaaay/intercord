# Client harness

Runs the plugin inside Discord's current web app, with an invented user and no Discord account. Use it for anything a person would see or click in Discord.

```sh
cd tools/client-harness
npm ci --ignore-scripts
npm run setup    # pinned Vencord and Chromium, and the gateway
npm run check    # compiles the gateway, then runs every scenario and check
npm test         # offline tests of the harness's own rules
```

You need Node.js 24, Elixir 1.18 with OTP 27, Git and OpenSSL. Downloads, builds and `results/` go to `intercord-client-harness` in your user cache directory, about 1 GB. Set `INTERCORD_HARNESS_CACHE` to move them, but not to a path under `node_modules`. Never commit anything from there: it holds Discord's files and screenshots of its interface.

## What runs

- Vencord's web build with the plugin from `apps/vencord/plugin`, in a new Chromium profile for each scenario. `--plugin DIR` tests another copy.
- The repository's real gateway, once per host, with its own store and guest token.
- The plugin's own `chat.ts` and `liveBridge.ts` in Node, in place of the desktop app's IPC. The harness also opens Vencord Web over direct TLS to the operator.

It does not cover `native.ts`, Electron, real member sessions or a real account's data. The next section covers the first two. The lab gateway has no members or forums, so `forum-scroll` answers those calls itself, from [member.mjs](lib/member.mjs). It covers the plugin's views in Discord's layout, not a server.

## Vesktop

```sh
npm run check:vesktop    # Linux only
```

This runs the scenarios in Vesktop's own release instead of Chromium, with the plugin's real `native.ts`. The release is pinned by checksum in [vesktop.mjs](lib/vesktop.mjs). Every session has an empty profile with the invented account, and your own Vesktop is never read or changed. It needs `Xvfb`, `certutil`, `unshare`, `ip` and the libraries of an Electron app. On Ubuntu 24.04:

```sh
sudo apt-get install --no-install-recommends xvfb libnss3-tools libgtk-3-0t64 libasound2t64 libgbm1
```

Vesktop's main process uses Node, which no rule inside the browser can hold back. So the whole app runs in a [network of its own](lib/fence.mjs) that has nothing but loopback. Every name leads to a [local server](lib/front.mjs), which answers for Discord by the rules below and passes the operator's requests to the gateway. `vesktop-fence` tries to get out from the page and from Node on every run. A direct attempt to reach an address outside, or a port other than 443, is blocked but leaves no record.

The local server records every request that it answers as it came, with all header lines, and every message, ping, pong and close reason of a WebSocket. A request that it refuses fails the scenario, and only its method and address are reported. The web client records less: of a WebSocket only the messages, so pings and close reasons are not searched there, and of headers what Chromium shows the harness for a request.

One way out remains. The harness really downloads Discord's public files, by the rules below, and the app chooses which names under `/assets/` it asks for. So the app could put a little data into a file name, and Discord would see it. The harness searches those names for the operator's data, but not for your files. `/run` and your home folder are hidden from the app, except for its own folders there. It can still read everything else that you may read, such as `/tmp`, and reach programs that listen on a socket there. Use a throwaway machine if that matters.

Vesktop has Node's inspector switched off, so Playwright connects to Chromium's debugging port. The scenarios left out here are listed with their reasons in [vesktop/index.mjs](vesktop/index.mjs), and the run prints them.

The guest run takes a fixed route to the lab host. It uses Linux and an invented account.

### Signed-in members in Vesktop

Install the root and identity dependencies with `npm ci --ignore-scripts` and `npm ci --prefix services/identity --ignore-scripts` from the repository root. Run the setup above, then set `INTERCORD_TEST_MONGOD` to the absolute path of MongoDB 8.0.40 and run `npm run check:member` from this directory. This Linux run also needs Rust and Cargo to build the port fixture.

The Client harness workflow runs these scenarios once a day in four parts, and when it is started by hand. `--part 2/4` runs the second of four parts. Name a new file of this folder in [member/index.mjs](member/index.mjs), or no part starts.

`member-channels` uses the MongoDB port fixture for a real worker and member gateway. The generated Vencord build pins a test issuer and trusts the harness's certificate authority in Node. The harness answers the Electron consent prompt, captures the clipboard write and intercepts the browser launch. It passes the code to the issuer fixture's simulated browser, so no system browser opens. The invented account signs in and joins from the page. A second member sets up the channels and sends the live post. The leak check also searches the issuer and its simulated Discord peer's request records, the host's authenticated socket, and the fixture owner's requests.

`member-actions` signs in the same way. It uses Discord's message toolbar, context menu and keyboard to reply, edit and delete, checks the results against the fixture owner's history, and drops an acknowledgement to exercise Retry. It pauses renderer timers to check live edits and parent deletion, then measures 12 quiet seconds with the socket open. The proxy can cut just the member's socket, so the scenario can check that polling removes a missed deletion. Finally, the fixture owner revokes posting and then viewing, and the scenario checks that the composer, channel and messages disappear without a reload.

`member-reactions` signs in, sees the fixture owner react live and joins with the mouse and the keyboard. It picks an emoji in Discord's picker from the toolbar and opens it from the menu, loses an answer after the host stored the reaction, and compares the row with the host after each step. The fixture owner then takes away posting, which leaves reactions as they are, adding new emoji, which takes away the picker. The member opens the list of who reacted from the message menu, chooses an emoji there with the keyboard and watches the list follow the fixture owner. With `MANAGE_MESSAGES` they remove one reaction there and all of them from the message menu, and losing the right takes the controls away. Losing the channel closes the open list.

`member-admin` creates, renames, moves, reorders, hides, restores and deletes a text channel using Server Settings while a signed-in fixture member observes the host. In a fresh Vesktop profile the ordinary member sees the changes made by the fixture owner. The scenario checks the host's refusal of member management requests, the slowmode countdown and preserved draft, the owner's bypass, and the directory across socket reconnects and reopening the community. The fixture prepares the two categories and their anchor channel.

`member-reads` signs the same member in on two Vesktop profiles. It reads a text channel on one and checks that the mark leaves the other, together with the icon's, after a notice on the socket. It then marks the channel as unread, leaves both devices on it, takes away and restores the right to see an announcement channel, and marks the whole server as read. Muted channels, closing with a mark still waiting and failures of the host are covered by the client's unit tests.

`member-alerts` signs one member in on two Vesktop profiles while the owner mentions them. It compares the numbers on the channel and the icon and the alerts of both, cuts the sockets, clicks an alert from a Discord channel, reads on one device and looks at the other, posts into the open channel of a window without focus and of a hidden one, which may read a page only for a mention, turns on Discord's streamer mode, takes the channel away and kicks the member. The fence has no system notifications, so the scenario replaces the browser's `Notification` before Discord loads, and Discord's own code runs up to there. It does not cover the sound or Do Not Disturb, which the unit tests do.

`member-typing` lets one member type in a second Vesktop profile. The other one sees the sentence above the text box, sees the same sentence in the accessible status, and sees it go when the message arrives.

`member-mentions` lets a member and the owner mention each other in two Vesktop profiles. They choose from the suggestions with the keyboard, leave the channel with an unsent mention, mention a role and everyone, edit the message and reply with the switch off and on. It compares what each request carries with the pills and the highlighted rows on both screens, checks the names in quotes, pins and search results, and removes a third member, whose mention then has a neutral name. The picker must not ask Discord for a picture.

`member-polls` lets the owner write a poll in the dialog with the keyboard and an emoji, in one Vesktop profile, and a member vote in the other. The answers to the post and to a vote get lost once, and the host must have one poll and one vote. The member loses the right to start polls while their own dialog is open, which keeps the text. The owner ends the poll from the message menu, and both screens show the winner. The scenario checks the focus through live changes, long and right-to-left texts, and the question as plain text in a quote and a search result.

`member-everyday` is the acceptance run for everyday chat. Two members have more than one page of messages loaded in two Vesktop profiles. Each is cut off once, socket and requests, while the other posts, edits, deletes, replies, reacts, pins, runs polls and mentions on screen, and while the first one's second device reads another channel. The scenario checks that nothing reaches the window meanwhile. Afterwards it compares every row, the unread marks and the numbers of both screens with what the host answers each of them, without a reload. Then both search the same word. A hidden channel must not change a byte of the host's answer, and its hit, count and name must leave the open results when the right to see it is taken away.

`member-private-threads` lets a member start a private thread, whose answer gets lost once, and invite a second one with the picker and later with a mention. The second one sees the mark, reads and answers live, and reads again after a lost connection. The author closes the thread, the fixture owner locks it, and the author removes the second member while that one is writing: the page must lose the thread, its texts and the draft, and the socket must stay silent about it. Before the invite and after the removal, each route must answer that member exactly as for a thread that never was. A third member without a screen follows every notice from the start to the end and must hear of no thread.

`member-message-threads` starts a thread from a message with its toolbar, in a text channel and with an answer that gets lost, and from an announcement with its menu. Both members find it at the message and in the list, no second one is offered, and it outlives the deleted message. The fixture owner also takes the rights to start and to write in threads away, and the controls follow. The time after which the thread closes is chosen in the form and changed in its menu, and the host must have both.

`member-admin-catalog` uses two signed-in Vesktop profiles to check category and announcement management, announcement posting rights, category permission inheritance, and permissions when moving a channel. The owner makes changes through Server Settings and the member sees their effects live and after reconnecting.

`member-roles` opens two signed-in Vesktop profiles. The owner uses Server Settings for category, channel and member overwrites and the signed-in fixture for role changes. It compares both screens with direct history and post requests, checks the owner-only role command, and exercises live revocation, missed revocation on reconnect, and member-list order and colors.

`member-role-management` is the acceptance run for roles. No role is changed through the fixture owner: the owner and the member make every change on screen, and the rest are direct requests with the member's own session. The owner creates, orders and gives a role with Manage Roles, and the member then manages the roles below it. The scenario compares what the member's page locks with what the host refuses, sends each kind of request once for a lower role so that a refusal is not just a malformed request, and checks that nothing was stored. It follows one channel through rules for everyone, a role, a category, the channel and a member. Then a permission, an assignment and a role are taken away while the member types with the Roles page open, live, with the socket cut and, for the assignment, after a restart. A third member has no screen and is checked at the host. Allow against deny between two roles is in `member-roles`; expired and repeated requests and races are in the [worker's tests](../../services/storage-mongo/tests/port/role_commands.rs).

`member-media` uses two signed-in Vesktop profiles to send a picture and a file through the picker, see the live post, and verify the downloaded bytes. It checks picker and host refusals against MongoDB and the private object directory, including upload refusals during a timeout. It checks download access after a channel is hidden, a member is kicked and the message is deleted. At the end it sends an animated GIF, which plays by itself, stops at its first frame with reduced motion, and plays under the pointer and with keyboard focus. The leak audit includes attachment filenames and IDs. The fixture uses a 1 MiB file limit and a two-file message limit; the host checks file count at posting, not during separate uploads.

`member-voice` is a real call between two members in two Vesktop profiles, each with a microphone that says a tone of its own. It goes through the real gateway, worker, voice service and coturn, with the relay's script, private link and firewall from `deploy/coturn`. Both join with a click on the channel. One has muted themselves in Discord, joins muted and unmutes; the other is heard at once. The scenario measures on the received tracks that each hears the other's tone and nothing else, over a relayed UDP path, then silence while one is muted and after they have left, with the microphone closed. A member without Connect is not offered to join, and the host refuses a direct request with that member's own sign-in. The windows stay in their closed networks: a [line for datagrams](lib/datagrams.mjs) leads to the relay and nowhere else. The relay has no certificate here. What members hear through a loudspeaker, a real microphone and a public network are not part of it.

`member-pictures` adds a camera and a shared window to a call of three. Chromium brings the camera, and `xterm` is the window that Vesktop's own picker offers. That needs a window manager, because Chromium lists no other windows. Bob cancels once. With a chosen camera that is not plugged in, no other one opens. Then he shares both, lowers the quality, and then loses the right, signs out, is kicked and closes his window. After each of these every track has ended, no packet from his relay ports reaches the voice service, and the two others hear each other. The voice host counts the packets there. A sign of the system that a camera is in use does not exist under Xvfb, so nothing here looks for one.

`member-stage` is a stage with three members. Joining opens nobody's microphone. The owner speaks by right, dismisses a request, invites, and sends the speaker back. From the host's answer on, both others listen for ten seconds and must not hear that tone again, once with the app as it is and once with an app that closes neither its microphone nor its connection. Then an invitation runs out, a moderator loses the right while speaking, another is kicked, and the host restarts. Each time the scenario measures who is heard, and asks the host past the app for a seat that speaks.

This scenario also needs `INTERCORD_TEST_TURNSERVER`, the absolute path of the `turnserver` that [deploy/coturn/build.sh](../../deploy/coturn/build.sh) makes, `nftables`, `iproute2`, and sudo without a password, because the relay makes networks and both services run as users of their own. Run it only on a machine that you will throw away.

`member-link-cards` runs the real unfurl program against an invented site with a public address, in a network of its own, without the program's systemd sandbox. It is built from its source with this site's authority as the only trusted one. Before the operator turns link previews on, the host asks the program for nothing. Then a member posts a link, both windows show the same card with the host's small copy of the picture, and the site has seen one visit to the page and one to the picture. Both Vesktop apps run in the harness's closed network, where a request to the site would fail the run. An edit replaces the card, angle brackets hide it and a deletion removes it. A message with a link and a sticker shows the card above the sticker. After the member loses the channel, the card is gone from their window, and the host refuses the page and the picture. Edits and the deletion are direct requests with the window's session.

`member-moderation` uses the member menu and server settings as the owner, then opens a fresh profile as the affected member. It checks timeout expiry, removal and reconnects, kick and ban notices, sign-in and rejoining after removal, and rank checks in the menu and at the host. It reads the moderation receipts directly from the fixture's MongoDB and checks them against the successful requests. At the end the audit log must have exactly the accepted actions of the whole run, in order, in MongoDB, at the route and on the page.

`member-automod` is the acceptance run for automatic moderation. The owner sets a word rule on the AutoMod page while the member types. The member's post, edit, forum post and forum reply are then refused on screen: the text stays, only its author sees the notice, nothing is sent again after a reconnect, and no collection holds the refused text. It checks an exempt channel and role, a role that is taken away, a member with Manage Guild who changes the rules, a mention rule, a restart and a rule that is turned off. Assignments and posts in the exempt channel are direct requests with the window's session, and the third member has no screen.

`member-audit-log` causes every action type of the [audit log](../../docs/audit-log.md) that has a route once or more with direct requests of the owner and a moderator, together with refused and repeated ones. A type in the table there that the scenario does not cause makes it fail, unless the scenario names it as one that has no route yet. It compares who, whom, why, what changed and the order on the Audit Log page with the route and the rows in MongoDB, before and after a restart. The owner gives the right to see the log on the Roles page. A member without it sees neither the page nor the route, also after losing it.

`member-icon` uses the real gateway route, storage worker and `intercord-media` program, without the program's systemd sandbox. The owner uploads a picture with the keyboard on the Overview page, and both open windows show the version that the host made. It checks that nothing is sent before Save, that the metadata and the edges of the file stay on the computer, a conflict with a newer picture, removal, the audit log, and refusals for a member without the right and one who loses it with a picture chosen.

`member-expressions` uses the real gateway routes, storage worker and `intercord-media` program, without the program's systemd sandbox. A member who gets the right adds emoji on the Emoji page, also after a lost answer, and both members use them through the completion and the picker. The owner renames and deletes them, which the other member sees without a reload. It checks that a GIF is refused before the upload, that the picture is made small and its metadata stays on the computer, and that a right taken away closes the page and is refused by the host. The owner sets the icon of a role as a picture and as an emoji and removes it, and both members see it in messages and at the role's heading in the member list. One Save sends the icon with the other changes of the role, and Reset takes it back. Giving the roles is a direct request.

`member-onboarding` uses the real gateway routes and storage worker. An editor chooses the default channels on the Onboarding page, writes two questions, looks at the preview and switches it on. A member from before is not interrupted. The same account leaves and joins again, answers with the keyboard, goes back and leaves the questions. Every switch is locked then, another channel can still be opened, and opening the community again asks again. The member continues, and a lost answer is looked up. It checks the channel list after answers, switches, an opened channel and a mention, and that a hidden channel goes and comes back. With too few default channels every channel is shown and the page says why. A second save, sent as a direct request, keeps the first editor's change. Whoever leaves and comes back is asked again. Axe checks the new screens.

`member-stickers` uses the same parts for stickers and the banner. The owner adds two stickers in the dialog, one with a lost answer, and changes the name of one. Both members send them from the picker, alone and with a text, and a message whose answer was lost goes out again with Retry and is there once. A reply, the search and a pin show them. The owner chooses a banner on the Overview page, which both see at once above the channels, and it goes up with the list. The host is killed and started again, one member leaves the community and comes back, and both are still there. Then the owner deletes a sticker, which leaves its name, and removes the banner, and a member who is kicked keeps nothing of either on the screen. A member without rights finds no settings, and the host refuses their requests. Axe looks at the page, the dialog, the picker, Overview and the channel list with the banner. Every picture must come from the host, with the member's session and once a visit.

`member-customization` is the acceptance run for customization and onboarding. It follows all of it through five members, four of them in Vesktop profiles of their own, with the real gateway, worker, MongoDB, sign-in service and `intercord-media` program, without the program's systemd sandbox. The owner sets a banner and a role's icon, a member with the right adds an emoji and a sticker, and both are sent in one message. A member without a right, one who may only add and one who may only manage send every change that they may not make as direct requests. Each is refused, and nothing of the community in MongoDB changes but read positions and sign-ins. Then a fourth person joins, gets a question with the new emoji, answers it and sees the chosen channels. The scenario compares the pixels, size and file of every picture and the text of the messages between the windows, and the host's answers byte for byte between all members. It does so again after the gateway, the worker and the database were killed, and after that person has left and joined again, who is then asked again. Each picture on a page has to be the host's file, and the runner fails if a window asks any other host. A right that is taken away closes the page and is refused at once. A deleted emoji and sticker leave the same names for everybody, also for who opens the community later. At the end `--verify` must find no problem. The questions are saved with a direct request, and the member who manages has no screen.

`member-ownership` is the acceptance run for server ownership and settings. It puts both signed-in profiles in two communities, with one gateway and worker per community, a shared MongoDB database and the real `intercord-media` program, without the program's systemd sandbox. The owner uploads a JPEG with a GPS position on the Overview page. The scenario searches every request to both hosts and the picture that they serve for the file's name, text and position. Someone who has not signed in sees the picture on the sign-in and join screens. After the transfer, the former owner's open page closes without sending the picture chosen there, the host refuses that member's direct requests and stores nothing, and the new owner replaces the picture. It compares the second community's complete responses, picture and stored rows across the transfer, a restart of gateways, workers and database, and a restore. For the restore, the fixture saves the first community with `--backup`, deletes its rows, checks that none are left and runs `--restore` beside the second community. A third profile that never saw the picture then shows it before signing in. The fixture extends the original proof receipts' expiry for comparison, then allows new receipts when the profiles sign in again. The real issuer scopes member IDs to each community. The [two-community worker test](../../services/storage-mongo/tests/port/two_communities.rs) also checks consent for the identical recipient ID and generation in both communities.

`member-host-restart` kills the gateway, the worker and the database while two members have the community open, a third member has signed out and a fourth was kicked a moment before. A fifth is kicked while nothing runs. Both windows must connect again by themselves, with the bearers that they had and without the sign-in service, keep a text that was not sent, and chat on. The other three must stay out, and those who were kicked must learn why.

## Network rules

Node downloads the app page and files under `https://discord.com/assets/` for Chromium, without cookies, headers or a token. REST and Gateway calls are answered locally, as are the few background requests listed in [network.mjs](lib/network.mjs). In the member suite, so is a member's picture at Discord's picture server, in the one address form that the plugin uses. Any other request is blocked and fails the scenario.

Chromium's own connections, such as a WebSocket in a worker, a request in a shared worker or WebTransport, end at a listener on this machine that records them with their address. One picture of Discord's loading screen may ask there while a scenario's page is being left, see `expectedWhileLeaving` in [session.mjs](lib/session.mjs). WebRTC is refused in the page. Chromium's mDNS responder, which would listen on UDP 5353 on every address and make Windows Firewall ask, is switched off, and every start checks that. `network-guard` tries each of these on every run and fails if one leaves no trace.

After each scenario the page gets five more seconds, which covers the plugin's four-second poll, and the browser closes. A leak on a longer timer can be missed. The harness then searches the recorded traffic for Discord credentials at the operator, and for operator data in anything meant for Discord: every ID of the community and its channels, categories, roles and members, all names except role names, all topics, and every message. It reads plain, JSON, URL-encoded, base64 and hex text. It does not find a copy that is compressed, encrypted, encoded in another way or spread over several messages, headers or requests.

Do not add a real account, token or browser profile.

If the plugin ever compresses or encodes its traffic in another way, extend the search in [leaks.mjs](lib/leaks.mjs) in the same change.

## Sandbox

The page runs Discord's live code, so Chromium must start with its own sandbox. The harness checks this on every start and stops if the sandbox is missing. There is no fallback. Windows and macOS need nothing. Linux needs unprivileged user namespaces. Ubuntu 23.10 and later restrict them with AppArmor: allow them for the Chromium in the harness cache with an [AppArmor profile](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md). `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` also works until the next restart, but lifts the restriction for every program, so keep it to throwaway machines. Do not run the harness as root.

## Results

The run exits with 0 only if every required scenario in [scenarios/index.mjs](scenarios/index.mjs) and the applicable patch and network checks ran and passed. A scenario or check also fails after three minutes, not counting the gateway's start, or if the plugin leaves an error uncaught. `results.json` names the plugin's hash, the repository commit, the Discord build and the pinned versions. `--only NAME,NAME` runs part of the list for development and always exits with 1. `--jobs N` sets how many run at once, 3 by default. `--channel canary` or `--channel ptb` takes the start page, and with it the whole build, from that release channel of Discord.

The web and both Vesktop suites require `discord-return`. It checks the Discord draft, conversation, focus and menu against the original view and scroll against Discord's own Friends round trip. The web suite also requires direct Vencord Web hover, menus, keyboard, axe and return checks. The signed-in Vesktop suite requires the member axe check.

The axe check compares with Discord's own page in the same session and prints matching Discord rule IDs. The web bridge uses fixtures for settings and forums. The member check scans real signed-in surfaces, including consent, pending sign-in, settings, invites, the forum and the member popout.

For the screen reader comparison, dispatch **Client harness** with **Compare NVDA speech on hosted Windows** enabled. On a disposable hosted Windows desktop, run setup, install headed Chromium with `node --import ./lib/config.mjs node_modules/playwright-core/cli.js install chromium`, then run `./nvda.ps1` from this directory. The script checks logged NVDA speech by action using the invented Discord account and the lab's writable web bridge. It downloads a signed portable copy for the run and prints its speech log before cleanup.

`patch-drift` loads all of Discord's modules. Each patch must match exactly one module, and each replacement must change it and still parse. A patch that matches several modules fails, because Vencord patches whichever loads first.

A clean run takes under two minutes. On a machine that is already busy it can take several, and waits can run out: use `--jobs 1` there, or start the Client harness workflow by hand.

## Add a scenario

Create `scenarios/your-name.mjs` and add `your-name` to `scenarios/index.mjs`.

```js
export const title = "What a person can do";
export async function run({client, operators: [operator]}) {
  await client.discordChannel();
  await client.open();
  await client.write("Hello");
  await client.row("Hello").waitFor();
}
```

`run` also receives `openSecond()` for another desktop client of the same operators, and `openWeb()` for Vencord Web. Optional exports are `hosts` for more than one operator, `extend`, which adds or replaces methods of the desktop bridge, `start` (`"channel"` or `"friends"`), `limit` in milliseconds for a scenario that needs more than three minutes, and `holdModule`, which delays the Discord script containing a text. Wait for conditions and never for a fixed time. Check the effect of an action, not only that a control exists, and try the scenario on a plugin you broke on purpose. [client.mjs](lib/client.mjs) has the shared actions.

## When it fails without a change here

A failure names what was not ready: the gateway process or its port, files still loading, Vencord, the plugin or the community. It prints the end of the gateway and page logs, and `results/` has both in full next to the screenshot.

Discord ships new builds often. Start with `patch-drift`, then the logged errors and the screenshot in `results/`. An "Unexpected network use" line can be a new background request. Add it to the list only if it is harmless to answer with 404.
