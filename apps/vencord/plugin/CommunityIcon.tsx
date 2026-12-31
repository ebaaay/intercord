// SPDX-License-Identifier: GPL-3.0-or-later
import * as DataStore from "@api/DataStore";
import { React, useEffect, useState, UserStore, useStateFromStores } from "@webpack/common";

import { api, desktopIcon } from "./api";
import { createIconCache, type IconCommunity } from "./communityIconCache";

const cache = createIconCache(DataStore, async (...args) => desktopIcon?.(...args), async address => api.discover(address));
export const rememberIcon = cache.update;
export const forgetIcon = cache.forget;
export const loadIconNow = cache.loadNow;
export const iconSource = cache.source;
export const keepIconsOf = cache.keepOnly;

// The hash of the picture that is on the screen for this community.
export function useLoadedIcon(address: string) {
    const account = useStateFromStores([UserStore], () => UserStore.getCurrentUser()?.id ?? "");
    return React.useSyncExternalStore(cache.subscribe, () => cache.loaded(account, address));
}

export function CommunityIcon({ address, name, account, host, rail = false }: {
    address: string; name: string; account?: string; host?: Pick<IconCommunity, "origin" | "id">; rail?: boolean;
}) {
    const current = useStateFromStores([UserStore], () => UserStore.getCurrentUser()?.id ?? "");
    const identity = account ?? current;
    const src = React.useSyncExternalStore(cache.subscribe, () => cache.source(identity, address, host));
    const [broken, setBroken] = useState<string>();
    useEffect(() => { void cache.update(identity, address); }, [identity, address]);
    if (src && broken !== src) {
        return <img className="ic-community-picture" src={src} alt="" onError={() => setBroken(src)} />;
    }
    const initials = name.split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase();
    return rail
        ? <span className="ic-rail-initials" aria-hidden="true" data-initials={initials} />
        : <span className="ic-community-initials" aria-hidden="true">{initials}</span>;
}
