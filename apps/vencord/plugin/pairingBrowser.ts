// Hands the one-use pairing code to the person, never to the renderer or a URL.
// The system browser opens at the pinned service's /pair page and nowhere else.
export async function pairInBrowser(issuer: string, code: string, signal: AbortSignal) {
    // Loaded on use, because only the desktop app has it.
    const { clipboard, dialog, shell } = await import("electron");
    const page = issuer + "/pair";
    const { response } = await dialog.showMessageBox({
        title: "Sign in to Intercord",
        message: "Continue in your browser",
        detail: "Your browser opens " + page + ". Paste this code when the page asks for it, either before or after " +
            "you sign in with Discord:\n\n" + code + "\n\nUse the code only on that page and don't share it. " +
            "It works once and expires two minutes after you started.",
        buttons: ["Copy code and open browser", "Cancel"], defaultId: 0, cancelId: 1, noLink: true, signal
    });
    if (response !== 0 || signal.aborted) throw new Error("Pairing cancelled");
    clipboard.writeText(code);
    await shell.openExternal(page);
}
