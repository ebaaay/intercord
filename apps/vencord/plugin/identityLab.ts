import type { Connection } from "./chat";
import type { MemberRoute } from "./memberRoute";

// Only a separately staged, loopback-only build supplies this, together with the
// lab's own route from apps/vencord/lab. Neither a host capability nor IPC can
// enable a fixture or choose an issuer.
export interface IdentityLab {
    domain: string;
    route: MemberRoute;
    connection: (signal: AbortSignal) => Connection;
}

export const identityLab: IdentityLab | undefined = undefined;
