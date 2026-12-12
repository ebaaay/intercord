export interface DiscoveryV1 {
    version: 1;
    origin: string;
    default: string;
    communities: Record<string, string>;
}
