// Only a separately staged, loopback-only build supplies these test pins.
// Neither a host capability nor IPC can enable a fixture or choose an issuer.
export interface TestRoute {
    ca: string;
    port: number;
    network?: "isolated-compose";
}

export interface IdentityLab {
    gateway: TestRoute;
    issuer: TestRoute;
    pair: (handle: string, signal: AbortSignal) => Promise<void>;
}

export const identityLab: IdentityLab | undefined = undefined;
