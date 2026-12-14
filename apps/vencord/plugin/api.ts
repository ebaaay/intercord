import type { PluginNative } from "@utils/types";

import { createWebClient } from "./webClient";
import { webHost } from "./webHost";

type Desktop = PluginNative<typeof import("./native")>;
const desktop = VencordNative.pluginHelpers?.Intercord as Desktop | undefined;
export const api = desktop?.community ? desktop : createWebClient(webHost);
export const configured = !!desktop?.community || !!webHost;

// Browser WebSockets can attach ambient cookies. Keep the browser on
// credential-free fetch until it has a suitably isolated transport.
export const live = desktop?.watch ? desktop : undefined;

export const membership = desktop?.observe ? desktop : undefined;
export type { MembershipObservation, MembershipStatus } from "./desktopMembership";
