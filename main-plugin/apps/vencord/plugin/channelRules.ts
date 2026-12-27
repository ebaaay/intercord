// What roles and members may do in one channel: the requests, and what the page
// computes. A rule allows or denies permission bits. No bits are no rule.
import { validMember } from "./membershipFeature";
import { record } from "./validation";

export interface RuleBits { allow: string; deny: string; }
export interface RuleTarget { type: "role" | "member"; id: string; }
export type Rule = RuleTarget & RuleBits;
export type RuleChange = RuleTarget & { from: RuleBits; to: RuleBits; };
export type Setting = "allow" | "deny" | "inherit";

export interface ChannelPermissions {
    id: string;
    name: string;
    type: string;
    parent: string | null;
    // The rules are those of the category.
    synced: boolean;
    rules: Rule[];
    // What each role may do in the whole community.
    roles: { id: string; permissions: string; }[];
    // What this member may do here, and so what they may change.
    own: string;
}

export const MAX_RULE_CHANGES = 50;
const MAX_RULES = 1000;
const ADMINISTRATOR = 1n << 3n;
// Administrator, Manage Channels and Manage Roles count for the whole community.
const everywhere = ADMINISTRATOR | 1n << 4n | 1n << 28n;
const nothing: RuleBits = { allow: "0", deny: "0" };

const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validBits = (value: unknown): value is string =>
    typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n;
const fieldCount = (value: Record<string, unknown>, count: number) => Object.keys(value).length === count;

export const ruleKey = ({ type, id }: RuleTarget) => type + ":" + id;
const distinct = (list: RuleTarget[]) => new Set(list.map(ruleKey)).size === list.length;

function validTarget(value: Record<string, unknown>) {
    return value.type === "role" ? validId(value.id) : value.type === "member" && validMember(value.id);
}

function validRule(value: unknown): value is Rule {
    return record(value) && fieldCount(value, 4) && validTarget(value) && validBits(value.allow) && validBits(value.deny);
}

function validRuleBits(value: unknown): value is RuleBits {
    return record(value) && fieldCount(value, 2) && validBits(value.allow) && validBits(value.deny);
}

export function validRules(value: unknown): value is Rule[] {
    return Array.isArray(value) && value.length <= MAX_RULES && value.every(validRule) && distinct(value);
}

export function validRuleChanges(value: unknown): value is RuleChange[] {
    return Array.isArray(value) && value.length > 0 && value.length <= MAX_RULE_CHANGES && value.every(change =>
        record(change) && fieldCount(change, 4) && validTarget(change) && validRuleBits(change.from) && validRuleBits(change.to) &&
        !(BigInt(change.to.allow) & BigInt(change.to.deny)) &&
        // An older rule that has them may stay or go.
        !((BigInt(change.to.allow) & ~BigInt(change.from.allow) | BigInt(change.to.deny) & ~BigInt(change.from.deny)) & everywhere)
    ) && distinct(value as RuleChange[]);
}

export function parseChannelPermissions(doc: unknown, id: string): ChannelPermissions {
    if (!record(doc) || !fieldCount(doc, 8) || doc.id !== id || typeof doc.name !== "string" || doc.name.length > 1024 ||
        typeof doc.type !== "string" || doc.parent !== null && !validId(doc.parent) || typeof doc.synced !== "boolean" ||
        !validRules(doc.rules) || !validBits(doc.own) || !Array.isArray(doc.roles) || doc.roles.length > 250 ||
        !doc.roles.every(role => record(role) && fieldCount(role, 2) && validId(role.id) && validBits(role.permissions))) {
        throw new Error("Invalid channel permissions");
    }
    const { name, type, parent, synced, rules, roles, own } = doc as unknown as ChannelPermissions;
    return { id, name, type, parent, synced, rules, roles, own };
}

export function bitsFor(rules: Rule[], target: RuleTarget): RuleBits {
    const rule = rules.find(item => ruleKey(item) === ruleKey(target));
    return rule ? { allow: rule.allow, deny: rule.deny } : nothing;
}

const isNothing = ({ allow, deny }: RuleBits) => allow === "0" && deny === "0";
const sameBits = (one: RuleBits, other: RuleBits) => one.allow === other.allow && one.deny === other.deny;

export function withBits(rules: Rule[], { type, id }: RuleTarget, { allow, deny }: RuleBits): Rule[] {
    const rest = rules.filter(rule => ruleKey(rule) !== ruleKey({ type, id }));
    return isNothing({ allow, deny }) ? rest : [...rest, { type, id, allow, deny }];
}

export function settingOf({ allow, deny }: RuleBits, bit: bigint): Setting {
    if (BigInt(allow) >> bit & 1n) return "allow";
    return BigInt(deny) >> bit & 1n ? "deny" : "inherit";
}

export function withSetting({ allow, deny }: RuleBits, bit: bigint, setting: Setting): RuleBits {
    const mask = 1n << bit;
    return {
        allow: String(BigInt(allow) & ~mask | (setting === "allow" ? mask : 0n)),
        deny: String(BigInt(deny) & ~mask | (setting === "deny" ? mask : 0n))
    };
}

export function ruleChanges(from: Rule[], to: Rule[]): RuleChange[] {
    const targets = new Map([...from, ...to].map(({ type, id }) => [ruleKey({ type, id }), { type, id }]));
    return Array.from(targets.values()).flatMap(target => {
        const [old, now] = [bitsFor(from, target), bitsFor(to, target)];
        return sameBits(old, now) ? [] : [{ ...target, from: old, to: now }];
    });
}

export function applyRules(rules: Rule[], changes: RuleChange[]) {
    return changes.reduce((all, change) => withBits(all, change, change.to), rules);
}

// Everything from the host, except each single permission that was changed here.
export function mergeRules(mine: Rule[], before: Rule[], after: Rule[]) {
    return ruleChanges(before, mine).reduce((all, { from, to, ...target }) => {
        const theirs = bitsFor(after, target);
        const changed = BigInt(from.allow) ^ BigInt(to.allow) | BigInt(from.deny) ^ BigInt(to.deny);
        const pick = (key: keyof RuleBits) => String(BigInt(theirs[key]) & ~changed | BigInt(to[key]) & changed);
        return withBits(all, target, { allow: pick("allow"), deny: pick("deny") });
    }, after);
}

// What the changes start from after a save whose answer was lost: its values
// where the host has them now, and otherwise the old ones. Anything else was
// changed by somebody else, and the host must say so.
export function rulesAfterLost(before: Rule[], lost: RuleChange[], latest: Rule[]) {
    return applyRules(before, lost.filter(change => sameBits(bitsFor(latest, change), change.to)));
}

// Whether someone may do this without a rule of their own, in the order in which
// the host decides: the community, then @everyone here, then the roles here.
export function inherits({ rules, roles }: Pick<ChannelPermissions, "rules" | "roles">, target: RuleTarget, held: string[], bit: bigint) {
    const holds = target.type === "role" ? [target.id] : held;
    const base = roles.filter(({ id }) => id === "everyone" || holds.includes(id)).reduce((bits, role) => bits | BigInt(role.permissions), 0n);
    if (base & ADMINISTRATOR) return true;
    let allowed = (base >> bit & 1n) === 1n;
    const decide = (settings: Setting[]) => {
        if (settings.includes("allow")) allowed = true;
        else if (settings.includes("deny")) allowed = false;
    };
    if (target.type === "role" && target.id === "everyone") return allowed;
    decide([settingOf(bitsFor(rules, { type: "role", id: "everyone" }), bit)]);
    if (target.type === "member") decide(held.filter(id => id !== "everyone").map(id => settingOf(bitsFor(rules, { type: "role", id }), bit)));
    return allowed;
}

// Whether a member may do this, with a rule of their own or without.
export function allows(permissions: Pick<ChannelPermissions, "rules" | "roles">, member: string, held: string[], bit: bigint) {
    const target: RuleTarget = { type: "member", id: member };
    const usual = inherits(permissions, target, held, bit);
    // No rule takes anything from an administrator.
    if (permissions.roles.some(({ id, permissions: bits }) => (id === "everyone" || held.includes(id)) && BigInt(bits) & ADMINISTRATOR)) return true;
    const own = settingOf(bitsFor(permissions.rules, target), bit);
    return own === "inherit" ? usual : own === "allow";
}
