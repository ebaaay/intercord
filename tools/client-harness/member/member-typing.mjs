import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "Typing appears and clears across two signed-in Vesktop profiles";

export async function run({operators: [host], openSecond, ...first}) {
  await host.post(host.second, "The fixture owner starts the conversation");
  await signIn({...first, operator: host, actor: "alice"});
  const second = await openSecond();
  await signIn({...second, operator: host, actor: "bob"});
  const {client: reader} = first, {client: writer} = second;
  for (const client of [reader, writer]) await client.openRoom("arcade-fixture");
  const {members} = await host.owner.directory();
  const {name} = members.find(({id}) => id !== host.owner.memberId);
  const status = reader.page.locator('.ic-composer > span.ic-announcements[role="status"]');
  const line = reader.page.locator(".ic-typing");

  await status.waitFor({state: "attached"});
  for (const {client, bridge} of [first, second]) {
    await client.eventually(() => host.events.some(({op, channel, via}) => op === "watching" && channel === host.second && via === bridge.via),
      true, "The typing channel is watched");
  }
  await writer.composer.click();
  await writer.page.keyboard.type("A typing fixture message");
  const sentence = () => line.innerText();
  await reader.eventually(async () => (await sentence()).replace(/(?:\.\.\.|…)$/, ""), name + " is typing", "The reader sees who types");
  await reader.eventually(() => status.textContent(), await sentence(), "The status includes the same sentence");
  await writer.page.keyboard.press("Enter");
  await reader.row("A typing fixture message").waitFor();
  await reader.eventually(sentence, "", "The mark clears on arrival", 3000);
}
