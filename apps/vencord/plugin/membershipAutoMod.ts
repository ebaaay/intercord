import { ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, UnauthorizedResponse } from "./chat";
import { fields, noBody, requestTable, route, validRequestId, validRevision, type FeatureSession } from "./membershipFeature";
import { MAX_NAME, textProblem } from "./protocol";
import { RateLimitedResponse } from "./rateLimit";
import { record } from "./validation";

export type AutoModRule = {
    id: string;
    name: string;
    enabled: boolean;
    trigger_type: 1 | 5;
    keyword_filter: string[];
    allow_list: string[];
    exempt_roles: string[];
    exempt_channels: string[];
    mention_total_limit?: number;
    custom_message?: string;
};
export type AutoModRules = { revision: number; rules: AutoModRule[]; };
export type AutoModSave = AutoModRules & { request_id: string; };

export const autoModRequests = requestTable(
    route("GET", "/automod", noBody),
    route("PUT", "/automod", fields("revision", "rules", "request_id"))
);

export const ruleLimits = { 1: 6, 5: 1 };
const blankWord = /\p{Z}|\u00ad|\u034f|\u061c|[\u115f-\u1160]|[\u17b4-\u17b5]|[\u180b-\u180f]|[\u200b-\u200f]|[\u202a-\u202e]|[\u2060-\u206f]|\u2800|\u3164|[\ufe00-\ufe0f]|\ufeff|\uffa0|[\ufff0-\ufff8]|[\u{1bca0}-\u{1bca3}]|[\u{1d173}-\u{1d17a}]|[\u{e0000}-\u{e0fff}]/u;
const ignoredPart = /\p{Z}|\u0488|\u0489|\u1abe|[\u20dd-\u20e0]|[\u20e2-\u20e4]|[\ua670-\ua672]|[\ufff9-\ufffb]/u;

function wordValid(word: unknown) {
    return typeof word === "string" && Array.from(word).length <= 60 && !/[\p{Cc}\p{Cs}]/u.test(word) &&
        Array.from(word.replace(/^\*/, "").replace(/\*$/, "")).some(char => {
            const parts = Array.from(char.normalize("NFKD"));
            return !blankWord.test(char) && parts.length <= 4 && parts.some(part => {
                // A character of combining class zero prevents these marks from reordering in NFD.
                const bracketed = "\u0345" + part + "\u0334";
                return !ignoredPart.test(part) && bracketed.normalize("NFD") === bracketed;
            });
        });
}

export function ruleProblem(rule: AutoModRule): string | undefined {
    if (typeof rule.name !== "string" || textProblem(rule.name, MAX_NAME)) return "Enter a rule name of up to 100 characters with no surrounding spaces or hidden characters.";
    if (rule.custom_message !== undefined && (typeof rule.custom_message !== "string" || textProblem(rule.custom_message, 150))) {
        return "Enter a message of up to 150 characters with no surrounding spaces or hidden characters, or leave it empty.";
    }
    if (!Array.isArray(rule.keyword_filter) || !Array.isArray(rule.allow_list)) return "Enter a list of keywords and allowed words.";
    if (rule.trigger_type === 1 && (Object.hasOwn(rule, "mention_total_limit") || !rule.keyword_filter.length)) return "Add at least one keyword.";
    if (rule.trigger_type === 5 && (rule.keyword_filter.length || rule.allow_list.length || !Number.isInteger(rule.mention_total_limit) ||
        rule.mention_total_limit! < 1 || rule.mention_total_limit! > 50)) return "Enter a whole-number mention limit from 1 to 50.";
    if ([rule.keyword_filter, rule.allow_list].some(list => list.length > 100 || !list.every(wordValid))) {
        return "Use up to 100 entries per list, one word or phrase of up to 60 characters per line. A wildcard needs a word or phrase.";
    }
    if (!Array.isArray(rule.exempt_roles) || rule.exempt_roles.length > 20 ||
        !rule.exempt_roles.every(id => id !== "everyone" && validRequestId(id))) return "Choose up to 20 roles to exempt.";
    if (!Array.isArray(rule.exempt_channels) || rule.exempt_channels.length > 50 ||
        !rule.exempt_channels.every(validRequestId)) return "Choose up to 50 channels to exempt.";
}

function validRules(value: unknown): value is AutoModRule[] {
    return Array.isArray(value) && value.length <= 7 && value.every(rule =>
        record(rule) && validRequestId(rule.id) && typeof rule.enabled === "boolean" &&
        (rule.trigger_type === 1 || rule.trigger_type === 5) &&
        Object.keys(rule).every(key => ["id", "name", "enabled", "trigger_type", "keyword_filter", "allow_list",
            "exempt_roles", "exempt_channels", "mention_total_limit", "custom_message"].includes(key)) &&
        (!Object.hasOwn(rule, "custom_message") || typeof rule.custom_message === "string") &&
        !ruleProblem(rule as AutoModRule)) && new Set(value.map(rule => rule.id)).size === value.length &&
        value.filter(rule => rule.trigger_type === 1).length <= ruleLimits[1] &&
        value.filter(rule => rule.trigger_type === 5).length <= ruleLimits[5];
}

export function createAutoMod({ base, status, stop, currentMember, send }: FeatureSession) {
    return async function autoMod(memberId: string, change?: AutoModSave) {
        if (!currentMember(memberId)) throw new Error("No member session");
        if (change !== undefined && (!fields("revision", "rules", "request_id")(change) || !validRevision(change.revision) ||
            change.revision >= Number.MAX_SAFE_INTEGER || !validRequestId(change.request_id) || !validRules(change.rules))) {
            return { state: "invalid" } as const;
        }
        try {
            const response = send({
                path: base + "/automod", method: change ? "PUT" : "GET", body: change,
                limit: change ? 1024 : 2 * 1024 * 1024
            });
            if (!response) {
                stop("expired");
                return { state: "denied" } as const;
            }
            const doc = await response;
            if (status().state !== "active") return { state: "denied" } as const;
            if (record(doc) && Object.keys(doc).length === 2 && validRevision(doc.revision)) {
                if (!change && validRules(doc.rules) && (doc.revision !== 0 || !doc.rules.length)) {
                    return { state: "loaded", revision: doc.revision, rules: doc.rules } as const;
                }
                if (change && typeof doc.retry === "boolean" &&
                    (doc.revision === change.revision + 1 || doc.revision === change.revision && !doc.retry)) {
                    return { state: "saved", revision: doc.revision } as const;
                }
            }
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" } as const;
            }
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) } as const;
            if (error instanceof ForbiddenResponse || error instanceof NotFoundResponse) {
                return { state: "denied" } as const;
            }
            if (change && error instanceof NonceConflict) return { state: "conflict" } as const;
            if (change && error instanceof InvalidResponse) return { state: "invalid" } as const;
        }
        return { state: "indeterminate" } as const;
    };
}
