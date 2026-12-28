// What every page that changes a channel shares.
import { useEffect, useRef } from "@webpack/common";

import type { ChannelAction, ChannelResult } from "./membershipChannelEditor";
import type { SettingsPageProps } from "./SettingsParts";

export interface StepProps extends Omit<SettingsPageProps, "target"> { back: (said?: string) => void; }

export const failures: Partial<Record<ChannelResult["state"], string>> = {
    denied: "You can no longer change channels, so this was not done.",
    unauthorized: "Your session has ended, so this was not done.",
    missing: "It is gone, or you can no longer see it. Nothing was changed.",
    invalid: "The community refused this. Nothing was changed.",
    full: "The community is full. It holds 200 channels and categories, and 2,000 permission settings for roles and members in all of them together."
};
export const unknown = "Couldn’t confirm whether this was done. Try again to check. Nothing is done twice.";
export const limited = (seconds: number) => `You are changing channels too often. Try again in ${seconds} seconds.`;

// Repeating exactly the same action keeps its request ID, so the host knows it.
export function useAction({ session }: Pick<SettingsPageProps, "session">) {
    const last = useRef<{ key: string; id: string; }>(undefined);
    return async (action: ChannelAction): Promise<ChannelResult> => {
        const key = JSON.stringify(action);
        if (last.current?.key !== key) last.current = { key, id: crypto.randomUUID() };
        const result = await session.changeChannel(action, last.current.id).catch(() => ({ state: "indeterminate" as const }));
        if (result.state !== "indeterminate") last.current = undefined;
        return result;
    };
}

export function useOpen() {
    const open = useRef(true);
    useEffect(() => {
        open.current = true;
        return () => { open.current = false; };
    }, []);
    return open;
}
