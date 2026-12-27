// Run by intercord-host.sh inside mongosh, as the user of the database. Safe to
// repeat: it finishes what an interrupted run left open.
const { readFileSync } = require("node:fs");
const read = name => readFileSync(process.env.INTERCORD_ETC + "/" + name, "utf8");
const socket = encodeURIComponent(process.env.INTERCORD_SOCKET);

// The key file opens the server's own account. The unit switches off the rule
// that lets anybody on this machine create the first user.
const server = new Mongo("mongodb://__system:" + read("db-keyfile") + "@" + socket + "/?authSource=local&directConnection=true");
const admin = server.getDB("admin");
if (!admin.hello().setName) {
    const members = [{ _id: 0, host: "localhost:" + process.env.INTERCORD_DB_PORT }];
    admin.runCommand({ replSetInitiate: { _id: "intercord", members } });
}
for (let i = 0; !admin.hello().isWritablePrimary; i++) {
    if (i === 300) throw new Error("The database did not become ready.");
    sleep(200);
}
const users = server.getDB("intercord");
const account = { pwd: read("db-password"), roles: ["readWrite"] };
if (users.getUser("intercord_app")) users.updateUser("intercord_app", account);
else users.createUser({ user: "intercord_app", ...account });
