// The certificates of a run with real parts: an authority made for this run only, and what it signs. The browsers trust
// it the way a company's own authority is trusted, by policy, so their checks of name, time and chain stay as they are.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

export const TURN_NAME = "turn.intercord.test";

const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "pipe", "pipe"] });

export function createAuthority(directory, name = "voice-it") {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = file => `${directory}/${name}-${file}`;
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=${name}`,
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign",
        "-keyout", path("key"), "-out", path("cert"));
    return {
        certificate: path("cert"),
        text: () => readFileSync(path("cert"), "utf8"),
        // `days` can also name a certificate that is over already.
        sign(host, { days = 2, file = host } = {}) {
            const [key, request, cert, extra] = ["key", "csr", "crt", "ext"].map(kind => path(`${file}.${kind}`));
            openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", `/CN=${host}`, "-keyout", key, "-out", request);
            writeFileSync(extra, `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`);
            const day = 86_400_000;
            const when = at => new Date(at).toISOString().replace(/[-:T]|\.\d+/g, "");
            const issue = (...time) => openssl("x509", "-req", "-in", request, "-CA", path("cert"), "-CAkey", path("key"), "-extfile", extra, "-out", cert, ...time);
            if (days > 0) issue("-days", String(days));
            else {
                // OpenSSL takes times from 3.4 on. Earlier versions take a negative number of days, which later ones refuse.
                try {
                    issue("-not_before", when(Date.now() - 3 * day), "-not_after", when(Date.now() - day));
                } catch { issue("-days", "-1"); }
                if (Date.parse(new X509Certificate(readFileSync(cert)).validTo) > Date.now()) throw new Error("the certificate is not over");
            }
            return { key, cert };
        }
    };
}

/** For the main process of the plugin, which is this one here. In Discord it is the system that trusts somebody. */
export function trustInNode(authority) {
    setDefaultCACertificates([...getCACertificates("default"), authority.text()]);
}

/** Chromium reads this folder when it starts. init.sh has put an empty one there, for this run only. */
export function trustInChromium(authority) {
    const directory = "/etc/opt/chrome_for_testing/policies/managed";
    mkdirSync(directory, { recursive: true });
    writeFileSync(`${directory}/voice-it.json`, JSON.stringify({ CACertificates: [authority.text().replace(/-----[^-]+-----|\s/g, "")] }));
}
