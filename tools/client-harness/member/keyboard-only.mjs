import {run as useKeyboard} from "../scenarios/keyboard-only.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Use a signed-in community and return to Discord with just the keyboard";

export async function run({client, session, operators: [operator]}) {
  await operator.post(operator.second, "A member's earlier message");
  const before = await signIn({client, session, operator});
  await client.leaveThroughDiscord();
  await client.closed(before, "Sign-in setup must return to Discord");
  await useKeyboard({client}, "arcade-fixture");
}
