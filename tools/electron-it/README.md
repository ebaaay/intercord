# Electron test bed for screen capture

A plain Electron app that behaves like the two desktop hosts when a page asks for a microphone, a camera or the screen. Slice 16D plugs the real screen picker into it. Until then, a tiny stand-in picker shows that the bed works.

It never starts, changes or reads an installed Discord, and it contains no code from Discord or Vesktop.

## Run it

```sh
cd tools/electron-it
npm ci --ignore-scripts
npm run electron                      # download Electron 44.13.2 and 45.8.2, verify SHA-256
npm test                              # every profile
npm run test:faults                   # break the app one way at a time and expect the named check to fail
node run.mjs discord-44               # one profile, which is not the full check
node run.mjs --faults discord-44      # the faults of one profile
```

- **Linux:** the runner starts its own Xvfb, so `Xvfb` must be on `PATH`. `xvfb-run` is not needed.
- **Windows:** every window stays hidden.
- **macOS, or Linux without Xvfb:** add `--visible`. This opens windows on your desktop and captures your screen.

The two Electron builds need about 750 MB. Set `electron_config_cache` to move the download cache.

No npm install script is needed. `npm run electron` calls Electron's own installer, which checks each archive against the SHA-256 list in its npm package. The lockfile pins that package. A build that is already unpacked is not checked again.

### On Linux without root

Unpack the packages into a folder and run the tests on top of it. `apt-get download` needs no root and checks each package against the signed package index.

```sh
packages=$(apt-get -s --no-install-recommends install xvfb libgtk-3-0t64 libnss3 libasound2t64 libgbm1 | awk '/^Inst/ {print $2}')
mkdir debs && (cd debs && apt-get download $packages)
for deb in debs/*.deb; do dpkg -x "$deb" root; done
bash with-packages.sh /path/to/root npm test
```

Use a folder outside the repository. The package names are for Debian 13.

## Profiles

| Profile | Electron | Host | Stand-in loads |
| --- | --- | --- | --- |
| `discord-44` | 44.13.2 | Discord-like | before the host |
| `discord-45` | 45.8.2 | Discord-like | before the host |
| `vesktop-44` | 44.13.2 | Vesktop-like | before the host |
| `vesktop-45` | 45.8.2 | Vesktop-like | before the host |
| `vesktop-late-45` | 45.8.2 | Vesktop-like | after the host, as in Vesktop today |
| `discord-44-in-page` | 44.13.2 | Discord-like | before the host, with the picker inside the page |

- **Discord-like:** allows `media` for its own origin, refuses every other permission and has no display-media handler. This follows the audit of stable build 1.0.9275. Whether Discord also sets a permission *check* handler is not known, so the bed sets none.
- **Vesktop-like:** allows a short list, including `display-capture`, for its own top-level page, and registers a display-media handler. This follows the public source of Vesktop 1.7.3, which ships Electron 45.8.2. Frames inside the page get nothing.

`profiles.mjs` lists the exact check names per profile. A missing, extra or repeated name fails the run. Each check also has a deliberate fault in every profile that uses it.

## What slice 16D needs to know

1. **In Vesktop our handler would come too late.** Vesktop registers its handler first and loads Vencord when it creates its window. Electron cannot return a handler that is already set, so a late plugin can neither forward to it nor restore it. The stand-in therefore changes nothing when it loads after `ready`, and Vesktop's own picker asks the user. The two early Vesktop profiles show forwarding and restoring, but Vesktop does not load plugins in that order.
2. **Electron 45 asks for `display-capture` first.** Discord's current rules would refuse it, so a display-media handler alone is not enough. The stand-in answers that permission for the armed page only, and not for a frame inside it.
3. On Electron 44 the same request arrives as `media` with an empty `mediaTypes`.

### Plug in another picker

```sh
node run.mjs --picker <folder>
node run.mjs --faults --picker <folder>
```

The folder needs these files. `app/stand-in` is the example.

**`main.mjs`** exports `load(getSources, {inPage, visible, origin})`. It runs before `ready` in the early profiles and after the host is set up in the late one. `getSources()` returns a list of `{name, video}`; pass the chosen `video` to Electron. Keep windows hidden when `visible` is false. `origin` is the app's origin. `load` returns:

| Value | Meaning |
| --- | --- |
| `picker()` | The `WebContents` that shows the open picker, or `undefined`. For a picker inside the page, this is the page itself. |
| `unload()` | Closes the picker, ends all tracks and puts both host handlers back. The bed calls it more than once. |
| `armedMs` | How long a click stays valid, at most 5000. The expiry check waits this long. |
| `stats.pickers` | Times a picker opened |
| `stats.granted` | Times a source was handed to Electron |
| `stats.handled` | Calls to its display-media handler, including forwarded ones |
| `stats.asked` | Calls to its permission request handler, including forwarded ones |
| `stats.late` | `true` if it loaded after the host and therefore changed nothing |

The picker has one button per source with `data-source` set to its index, and `-1` for cancel. It must react only to trusted clicks.

**The picker decides who may use an armed click. It must not leave that to the host.** Before it answers a permission or display-media request, all of this must hold:

- The request comes from the top-level frame that was armed, within `armedMs`.
- That frame's URL has the app's origin.
- The request's own origin (`requestingUrl` or `securityOrigin`) is the app's origin too.

Anything else goes to the previous handler. One check uses a careless host that lets every origin through.

**`page.mjs`** exports `createSharing(native)`, which returns `arm()`, `stop()`, `microphone()`, `camera()` and `screen(event)`. The last three return a stream. `native.invoke(name, ...args)` calls `ipcMain.handle("picker:" + name)`, and `native.on(name, callback)` receives `picker:` messages from the main process. After `stop()`, a request that is still open must fail with `AbortError` and leave no live track.

**`faults.mjs`** exports `faults`, one or more for each check in each profile. Every entry names an exact piece of code, so it changes with the code.

An unarmed request without a previous handler must end in `AbortError`, which is what an empty answer to Electron gives. `discord-44-in-page` runs `load` with `inPage: true`. A picker with only one form can ignore the option.

## System audio is not covered

The stand-in never offers audio, and no check here says anything about it. Before screen sharing may carry sound, slices 16D and 16E must add it and test that:

- audio is its own choice in the picker, next to the source, and **off by default**
- without that choice, the capture has no audio track, also when the page asks for one
- with it, exactly one audio track arrives, and it ends on stop, window close and unload
- loopback audio is offered only on Windows, and other systems offer no such choice

The runner repeats this gap at the end of every run.

## Limits

- Fake devices only. Operating system prompts and real cameras are not covered.
- Clicks enter through Electron's `sendInputEvent`. The page sees a trusted event with a user gesture, but no physical mouse is involved.
- On Windows all windows stay hidden, and the bed captures its own two test windows as pages. It never lists or captures the user's screen, so real screen capture is tested only on Linux.
- Frames get their user gesture from Electron's `executeJavaScript`, not from a click.
- On Electron 45 the Discord-like host refuses the screen before any display-media handler runs. To test that handler anyway, two checks repeat the request with a host that allows it.
- Stopping the runner with Ctrl+C or `SIGTERM` removes its temporary folders. A forced kill cannot.
- Wayland and macOS were not tried.
