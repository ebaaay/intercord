// TLS for the one host that the bot can reach. Everything goes on to the relay outside
// its network through a socket in the file system.
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { createServer } from "node:tls";

const [dir] = process.argv.slice(2);
const server = createServer({ key: readFileSync(dir + "/key.pem"), cert: readFileSync(dir + "/cert.pem") }, client => {
    const relay = connect(dir + "/relay.sock");
    for (const [one, other] of [[client, relay], [relay, client]]) {
        one.on("error", () => other.destroy());
        one.on("close", () => other.destroy());
    }
    client.pipe(relay).pipe(client);
});
server.on("tlsClientError", () => {});
server.listen(443, "127.0.0.1", () => process.stdout.write("front\n"));
