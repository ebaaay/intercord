import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "A signed-in member searches and jumps to a loaded result";

export async function run({operators: [host], ...first}) {
  await host.post(host.second, "Searchable orchard fixture");
  await signIn({...first, operator: host, actor: "alice"});
  const {client} = first;
  await client.openRoom("arcade-fixture");
  await client.row("Searchable orchard fixture").waitFor();
  const field = client.page.locator(".ic-search input");
  await field.fill("orchard in:arcade-fixture");
  await field.press("Enter");
  const result = client.page.getByRole("region", {name: "Search Results"});
  await result.getByText("Searchable orchard fixture").waitFor();
  await result.getByRole("button", {name: "Jump", exact: true}).click();
  await result.getByRole("button", {name: "Close", exact: true}).press("Escape");
  await result.waitFor({state: "hidden"});
  await client.eventually(() => field.evaluate(node => node === node.ownerDocument.activeElement), true, "Escape returns focus to Search");
}
