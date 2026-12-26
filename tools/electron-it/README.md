# Electron test bed for screen capture

A plain Electron app that behaves like the two desktop hosts when a page asks for a microphone, a camera or the screen. Slice 16D plugs the real screen picker into it. Until then, a tiny stand-in picker shows that the bed works.

It never starts, changes or reads an installed Discord, and it contains no code from Discord or Vesktop.

## Run it

```sh
cd tools/electron-it
npm ci --ignore-scripts
npm run electron        # download Electron 44.13.2 and 45.8.2, verify SHA-256
npm test                # every profile
npm run test:faults     # break the app one way at a time and expect the named check to fail
node run.mjs discord-44 # one profile
```

On Linux without a display, put `xvfb-run -a -s "-screen 0 1280x720x24"` in front. The two Electron builds need about 750 MB. Set `electron_config_cache` to move the download cache.

No npm install script is needed. `npm run electron` calls Electron's own installer, which checks each archive against the SHA-256 list in its npm package. The lockfile pins that package.

## Profiles

| Profile | Electron | Host | Stand-in loads |
| --- | --- | --- | --- |
| `discord-44` | 44.13.2 | Discord-like | before the host |
| `discord-45` | 45.8.2 | Discord-like | before the host |
| `vesktop-44` | 44.13.2 | Vesktop-like | before the host |
| `vesktop-45` | 45.8.2 | Vesktop-like | before the host |
| `vesktop-late-45` | 45.8.2 | Vesktop-like | after the host, as in Vesktop today |

- **Discord-like:** allows `media` for its own origin, refuses every other permission and has no display-media handler. This follows the audit of stable build 1.0.9275. Whether Discord also sets a permission *check* handler is not known, so the bed sets none.
- **Vesktop-like:** allows a short list, including `display-capture`, for its own top-level page, and registers a display-media handler. This follows the public source of Vesktop 1.7.3, which ships Electron 45.8.2.

`profiles.mjs` lists the exact check names per profile. A missing, extra or repeated name fails the run.

## What slice 16D needs to know

1. **In Vesktop our handler would come too late.** Vesktop registers its handler first and loads Vencord when it creates its window. Electron cannot return a handler that is already set, so a late plugin can neither forward to it nor restore it. The stand-in therefore changes nothing when it loads after `ready`, and Vesktop's own picker asks the user. The two early Vesktop profiles show forwarding and restoring, but Vesktop does not load plugins in that order.
2. **Electron 45 asks for `display-capture` first.** Discord's current rules would refuse it, so a display-media handler alone is not enough. The stand-in answers that permission for the armed page only.
3. On Electron 44 the same request arrives as `media` with an empty `mediaTypes`.

To replace the stand-in, keep this shape or adapt `app/main.mjs`:

- `stand-in/main.mjs`: `load(getSources)` returns `stats`, `picker()` and `unload()`. The picker has one button per source with `data-source` set to its index, and `-1` for cancel.
- `stand-in/page.mjs`: `createSharing(native)` returns `tracks`, `stop()`, `microphone()`, `camera()` and `screen(event)`.
- `faults.mjs` names exact lines, so its entries change with the code.

## Limits

- Fake devices only. Operating system prompts, real cameras and system audio are not covered.
- Clicks enter through Electron's `sendInputEvent`. The page sees a trusted event with a user gesture, but no physical mouse is involved.
- On Windows all windows stay hidden, and the bed captures its own test window. It never lists or captures the user's screen, so real screen capture is tested only on Linux.
- Wayland and macOS were not tried.
