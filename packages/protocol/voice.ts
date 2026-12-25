export interface VoiceChatCapability {
    version: 1;
    transport: "sfu";
    encryption: "dtls-srtp";
    audioOnly: true;
}

export function parseVoiceChatCapability(value: unknown): VoiceChatCapability {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Unsupported voice chat capability");
    }
    const capability = value as Record<string, unknown>;
    if (Object.keys(capability).length !== 4 || capability.version !== 1 ||
        capability.transport !== "sfu" || capability.encryption !== "dtls-srtp" ||
        capability.audioOnly !== true) {
        throw new Error("Unsupported voice chat capability");
    }
    return { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
}
