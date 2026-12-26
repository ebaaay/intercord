import type { MessageBoxOptions, WebContents } from "electron";

import type { Sender } from "./desktopMembership";

// Hands the one-use pairing code to the person, never to the renderer or a URL.
// The system browser opens at the pinned service's /pair page and nowhere else.
export async function pairInBrowser(issuer: string, code: string, signal: AbortSignal, sender: Sender) {
    // Loaded on use, because only the desktop app has it.
    const { BrowserWindow, clipboard, dialog, shell } = await import("electron");
    const page = issuer + "/pair";
    const options: MessageBoxOptions = {
        title: "Sign in to Intercord",
        message: "Continue in your browser",
        detail: "Your browser opens " + page + ". Paste this code when the page asks for it, either before or after " +
            "you sign in with Discord:\n\n" + code + "\n\nUse the code only on that page and don't share it. " +
            "It works once and expires two minutes after you started.",
        buttons: ["Copy code and open browser", "Cancel"], defaultId: 0, cancelId: 1, noLink: true, signal
    };
    signal.throwIfAborted();
    let answer;
    if (process.platform === "darwin") {
        // Without a parent, macOS blocks the whole app until the box is answered
        // and `signal` cannot close it. As a sheet on its window it can.
        const parent = BrowserWindow.fromWebContents(sender as WebContents);
        if (!parent || parent.isDestroyed()) throw new Error("Pairing cancelled");
        answer = dialog.showMessageBox(parent, options);
    } else {
        // `signal` works without a parent here. A parent would lock the Discord
        // window until the box is answered, even during a call.
        answer = dialog.showMessageBox(options);
    }
    const { response } = await answer;
    if (response !== 0 || signal.aborted) throw new Error("Pairing cancelled");
    clipboard.writeText(code);
    await shell.openExternal(page);
}
