import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";

// Test-only DER for two disposable P-256 certificates. No openssl binary,
// saved private key, external CA, or certificate-verification override.
const hex = value => Buffer.from(value, "hex");
const sequence = (...items) => field(0x30, ...items);
const commonName = name => sequence(field(0x31, sequence(hex("0603550403"), field(0x0c, Buffer.from(name)))));
const algorithm = sequence(hex("06082a8648ce3d040302")); // ecdsa-with-SHA256
const authorityName = commonName("Intercord synthetic CA");

function field(tag, ...items) {
    const data = Buffer.concat(items);
    const n = data.length;
    const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
    return Buffer.concat([Buffer.from([tag, ...length]), data]);
}

function issue(publicKey, signingKey, names) {
    const extension = names
        ? sequence(hex("0603551d11"), field(4, sequence(...names.map(name => field(0x82, Buffer.from(name))))))
        : hex("300f0603551d130101ff040530030101ff"); // critical BasicConstraints: CA
    const utc = offset => new Date(Date.now() + offset).toISOString().slice(2, 19).replace(/\D/g, "") + "Z";
    const validity = sequence(field(0x17, Buffer.from(utc(-60_000))), field(0x17, Buffer.from(utc(7_200_000))));
    const data = sequence(
        hex("a0030201020201"), Buffer.of(names ? 2 : 1), algorithm, authorityName, validity,
        names ? commonName(names[0]) : authorityName,
        publicKey.export({ type: "spki", format: "der" }), field(0xa3, sequence(extension))
    );
    const signature = sign("sha256", data, signingKey);
    const certificate = new X509Certificate(sequence(data, algorithm, field(3, Buffer.of(0), signature)));
    return Buffer.from(certificate.toString());
}

export function ephemeralTls(...names) {
    const ca = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const server = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    return {
        ca: issue(ca.publicKey, ca.privateKey),
        cert: issue(server.publicKey, ca.privateKey, names),
        key: Buffer.from(server.privateKey.export({ format: "pem", type: "pkcs8" }))
    };
}
