# Intercord sidebar preview

Copy the contents of [plugin](plugin) into a Vencord source checkout under `src/userplugins/intercord/`. Build Vencord with `pnpm build --standalone` and point Vesktop's custom Vencord location at the resulting `dist` directory. Enable **Intercord** under Vencord → Plugins and restart the client.

Open Intercord's plugin settings and choose **Pin a community**. Enter a name, a domain like `games.example/retro` and the number of native entries to show above the pin. With a value of 1, the pin appears between the first and second native entries. Click the icon to edit its position or unpin it.

- A folder counts as one entry. Pins do not go inside folders. Positions follow the slot when native servers are reordered.
- Equal positions preserve creation order. Positions past the last native entry move to the end.
- The small arrow and hover text distinguish external communities. Names and addresses are ordinary Vencord settings and may sync if settings sync is enabled.
- This preview only saves bookmarks. It never contacts a host or changes Discord guild membership. Joining, chat, unread badges and drag-and-drop are pending.
- The plugin wraps the rendered list because Vencord's standard insertion hook only prepends entries. Discord updates can change that render function. Run `npm run check:sidebar -- path/to/web.js` from the monorepo root to check a supplied web bundle without executing it.
