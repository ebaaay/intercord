import type { MessageBoxOptions, WebContents } from "electron";

import type { Sender } from "./desktopMembership";
import { SignInFailure } from "./signInFailure";

// What the person sees and does outside Discord's page while signing in. A
// compromised page cannot change these texts. The system browser opens at the
// pinned service's /pair page only.
export interface Pairing {
    issuer: string;
    operator: string;
    code: string;
}

// Loaded on use, because only the desktop app has it.
const electron = () => import("electron");

// True if the person pressed the first button. "Cancel" is the default, so that
// Enter meant for Discord's composer never opens a browser or shares an account.
async function ask(sender: Sender, options: { message: string; detail: string; accept: string; signal: AbortSignal; }) {
    const { accept, signal, ...text } = options;
    const { BrowserWindow, dialog } = await electron();
    const box: MessageBoxOptions = {
        ...text, title: "Sign in to Intercord", buttons: [accept, "Cancel"], defaultId: 1, cancelId: 1, noLink: true, signal
    };
    signal.throwIfAborted();
    let answer;
    if (process.platform === "darwin") {
        // Without a parent, macOS blocks the whole app until the box is answered
        // and `signal` cannot close it. As a sheet on its window it can.
        const parent = BrowserWindow.fromWebContents(sender as WebContents);
        if (!parent || parent.isDestroyed()) return false;
        answer = dialog.showMessageBox(parent, box);
    } else {
        // `signal` works without a parent here. A parent would lock the Discord
        // window until the box is answered, even during a call.
        answer = dialog.showMessageBox(box);
    }
    const { response } = await answer;
    return response === 0 && !signal.aborted;
}

export async function openPairing({ issuer, operator, code }: Pairing, signal: AbortSignal, sender: Sender) {
    const page = issuer + "/pair";
    const accepted = await ask(sender, {
        message: "Continue in your browser",
        detail: "Community operator: " + operator + "\n\nYour browser opens " + page + ". Paste this code when the page asks " +
            "for it, either before or after you sign in with Discord:\n\n" + code + "\n\nUse the code only on that page and don't " +
            "share it. It works once and expires two minutes after you started.",
        accept: "Copy code and open browser", signal
    });
    if (!accepted) throw new SignInFailure("cancelled");
    const { clipboard, shell } = await electron();
    signal.throwIfAborted();
    clipboard.writeText(code);
    try {
        await shell.openExternal(page);
    } catch {
        throw new SignInFailure("browser");
    }
}

// Leaves anything the person has copied since then alone.
export async function forgetCode(code: string) {
    const { clipboard } = await electron();
    if (clipboard.readText() === code) clipboard.clear();
}

// The browser may be signed in to Discord with another account than the app.
// Ask before the operator learns which one it is.
export async function confirmAccount({ operator, signedIn, current }: { operator: string; signedIn: string; current: string; },
    signal: AbortSignal, sender: Sender) {
    if (signedIn === current) return;
    const accepted = await ask(sender, {
        message: "You signed in with a different Discord account",
        detail: "Signed in: Discord user ID " + signedIn + "\nThis app: Discord user ID " + current + "\nCommunity operator: " + operator +
            "\n\nIf you continue, the operator learns the first ID, and you take part in this community with that account.",
        accept: "Use the other account", signal
    });
    if (!accepted) throw new SignInFailure(signal.aborted ? "timeout" : "account");
}
