// What the real SFU and the real gateway of a run must agree on: one host with one community. The names are those of
// `Fixture` in services/storage-mongo/tests/port/fixture.rs.
import { createHmac, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";

export const ORIGIN = "https://intercord.test";
export const ISSUER = "https://id.intercord.test";
export const COMMUNITY = "0194ad36-298f-7b7a-aee5-a860e50fef23";
export const admissionKey = randomBytes(32);

// The public key of `Intercord.Gateway.VoiceGrant`. The SFU never sees the admission key.
export function grantKey() {
    const seed = createHmac("sha256", admissionKey).update(["intercord-voice-grant-v1", ORIGIN, COMMUNITY].join("\0")).digest();
    // The fixed start of an Ed25519 private key in PKCS #8. The seed follows.
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    return createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "jwk" }).x;
}

// The run has the real root to make its networks. The programs of the host get users of their own, as in production.
export const SFU_USER = 65534;
export const TURN_USER = Number(process.env.VOICE_IT_TURN_USER);
export const GATEWAY_USER = Number(process.env.VOICE_IT_UID);
export const GATEWAY_GROUP = Number(process.env.VOICE_IT_GID);
export const as = (user, program, ...args) =>
    ["setpriv", [`--reuid=${user}`, `--regid=${GATEWAY_GROUP}`, "--clear-groups", program, ...args]];
