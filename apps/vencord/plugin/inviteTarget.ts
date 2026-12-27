import { splitInvite } from "./inviteCodes";
import { canonicalAddress } from "./protocol";

// A domain names one operator for all its communities, so an invite for "domain"
// can be used at "domain/slug" and the other way round. Two slugs are two communities.
function sameCommunity(a: string, b: string) {
    const [domain, slug] = a.split("/"), [otherDomain, otherSlug] = b.split("/");
    return domain === otherDomain && (slug === otherSlug || !slug || !otherSlug);
}

// What to send when someone pastes `typed` to join `address`: a code, or a reason
// to send nothing. The code of another community must not reach this operator.
export function pastedInvite(typed: string, address: string): { code: string; } | { refused: string; } {
    const { address: front, code } = splitInvite(typed);
    if (code === undefined) return { code: typed.trim() };
    const target = canonicalAddress(front);
    if (code && (!front.trim() || target && sameCommunity(target, address))) return { code };
    return { refused: code && target
        ? `This invite is for ${target}, but you are joining ${address}. It was not sent. To use it, add ${target} to your sidebar and open it.`
        : `This is not a whole invite for ${address}. It was not sent. Copy all of it again, or paste only its code.` };
}
