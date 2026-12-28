// A separate worker keeps the issuer fixture's replacement of fetch away from the harness.
import {parentPort, workerData} from "node:worker_threads";
import {startDiscordIssuer} from "../../../services/identity/fixtures/issuer/discordAcceptance.mjs";
import {account} from "../lib/discord.mjs";

const received = [], discordRequests = [];
const issuer = await startDiscordIssuer({received, discordRequests, bobId: account.id, extraPeople: workerData?.extraPeople,
  usernames: {alice: "starlight-fixture-owner", bob: "cinder-fixture-member"}});
parentPort.postMessage({ca: issuer.ca, port: issuer.port, publicKey: issuer.publicKey});
parentPort.on("message", async ({command, code, actor}) => {
  try {
    if (command === "pair") await issuer.pair(code, actor);
    if (command === "close") await issuer.close();
    parentPort.postMessage({result: command === "traffic" ? {received, discordRequests, secrets: [...issuer.secrets]} : undefined});
  } catch {
    parentPort.postMessage({failed: true});
  }
});
