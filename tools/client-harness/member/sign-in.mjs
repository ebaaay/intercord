import {readFile} from "node:fs/promises";

export async function signIn({client, session, operator}) {
  const button = name => client.page.getByRole("button", {name, exact: true});
  const discord = await client.discordChannel();
  await client.pin().click();
  await button("Sign in to join").click().catch(() => { throw new Error("The community must offer sign-in before joining"); });
  let code;
  await client.eventually(async () => {
    code = await readFile(session.pairFile, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    return !!code;
  }, true, "The native consent prompt must copy a code and open the sign-in page").catch(error => {
    const status = operator.issuer.received.map(request => request.status ?? "no response");
    const marks = session.log.flatMap(line => /^app: member-fixture: (dialog|browser|refused browser)$/.exec(line)?.[1] ?? []);
    throw new Error(`${error.message.split("\n")[0]} (issuer ${status.join(", ") || "not reached"}, fixture ${marks.join(", ") || "not reached"})`);
  });
  await operator.pair(code);
  await button("Join community").click().catch(() => { throw new Error("A signed-in visitor must be able to join as a member"); });
  await client.room("general").waitFor();
  return discord;
}
