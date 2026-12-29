import {run as checkReturn} from "../scenarios/discord-return.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";
export {title} from "../scenarios/discord-return.mjs";

export async function run({client, session, operators: [operator]}) {
  const {channels} = await operator.owner.directory();
  await operator.post(channels.find(channel => channel.name === "general").id, "Member return fixture");
  const before = await signIn({client, session, operator});
  await client.leaveThroughDiscord();
  await client.closed(before, "Fixture sign-in must return to Discord");
  await checkReturn({client});
}
