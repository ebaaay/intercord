// Why a sign-in ended, as far as this client can tell, and what to do next.
// Shared by the native process, which decides, and the renderer, which shows it.
export type FailureReason = "cancelled" | "timeout" | "unreachable" | "browser" | "refused" | "unlisted" | "account" | "community" | "invite" | "banned";

export class SignInFailure extends Error {
    reason: FailureReason;
    constructor(reason: FailureReason) {
        super("Sign-in ended: " + reason);
        this.reason = reason;
    }
}

export const failureText: Record<FailureReason, [title: string, detail: string]> = {
    cancelled: ["Sign-in cancelled", "This community did not learn which account you use. Choose Check again when you want to start over."],
    timeout: ["Sign-in took too long", "The two minutes for approving in your browser ran out, or a question in the app wasn't answered within a minute. Choose Check again to get a new code. " +
        "If no browser page opened, check your default browser first."],
    unreachable: ["Couldn't reach the sign-in service", "If you had already approved in your browser, that didn't arrive here. " +
        "Check your internet connection, then choose Check again. If other sites work, the service may be down, so try again later."],
    browser: ["Couldn't open your browser", "Set a default browser on this computer, then choose Check again to get a new code."],
    // The service gives one answer for all of these.
    refused: ["Sign-in wasn't approved", "It was cancelled in the browser, the code ran out or was already used, or the service restarted. It " +
        "doesn't say which. Choose Check again to get a new code."],
    unlisted: ["Couldn't start sign-in", "The sign-in service refused to start one for this community. The community may not be registered " +
        "with it yet. Ask its operator."],
    account: ["Different account not used", "This community did not learn which account you use. In your browser, sign in to Discord with the account " +
        "you want to use, then choose Check again."],
    community: ["The community didn't accept the sign-in", "It may be offline or may have changed, or it may not let your account in right now. " +
        "It didn't give a clear reason. Choose Check again to retry, or ask its operator."],
    // Without a reason or a name, as in Discord. Those stay with the moderators.
    banned: ["You are banned from this server", "You can't read it or join it, not even with an invite, until someone lifts the ban."],
    // One answer for all of them, so that nobody can test codes.
    invite: ["This invite doesn't work", "It may have expired, been used up or been revoked. Ask for a new one. You have to sign in again to use it."]
};
