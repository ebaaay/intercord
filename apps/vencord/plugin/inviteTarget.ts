import { splitInvite } from "./inviteCodes";
import { canonicalAddress } from "./protocol";

// What to send when someone pastes `typed` to join `address`: a code, or a reason
// to send nothing. The code of another community must not reach this operator.
export function pastedInvite(typed: string, address: string, aliases?: readonly string[]): { code: string; alias?: string; } | { refused: string; } {
    const { address: front, code } = splitInvite(typed);
    if (code === undefined) return { code: typed.trim() };
    const target = canonicalAddress(front);
    if (code && (!front.trim() || target && target === address)) return { code };
    if (code && target && aliases?.includes(target)) return { code, alias: target };
    return { refused: code && target
        ? `This invite is for ${target}, but you are joining ${address}. It was not sent. To use it, add ${target} to your sidebar and open it.`
        : `This is not a whole invite for ${address}. It was not sent. Copy all of it again, or paste only its code.` };
}
