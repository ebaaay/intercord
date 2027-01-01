import {readFile, rm} from "node:fs/promises";

export async function signIn({client, session, operator, actor, index = 0}) {
  const discord = await client.discordChannel();
  await client.pin(index).click();
  await approveSignIn({client, session, operator, actor, index});
  await joinIfOffered(client, actor);
  return discord;
}

export async function approveSignIn({client, session, operator, actor, index, beforeApproval}) {
  const button = name => client.page.getByRole("button", {name, exact: true});
  await rm(session.pairFile, {force: true});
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
  await beforeApproval?.();
  await operator.pair(code, actor, index);
}

export async function joinIfOffered(client, actor) {
  const button = name => client.page.getByRole("button", {name, exact: true});
  const join = button("Join community"), general = client.room("general");
  await (actor ? join.or(general).first() : join).waitFor().catch(() => { throw new Error("The signed-in community must open or offer Join"); });
  if (await join.isVisible()) await join.click();
  await general.waitFor();
}

// Restart the host. These windows must find their way back by themselves, each with the bearer that it has or renews.
export async function staysSignedIn(host, views, restart) {
  const live = ({bridge: {via}}) => host.desktopSockets(via).find(socket => socket.readyState === socket.OPEN);
  const before = views.map(live), asked = host.issuer.received.length;
  await restart();
  for (const [index, view] of views.entries()) {
    const {page} = view.client;
    await view.client.eventually(() => !!live(view) && live(view) !== before[index], true, "The window must connect again", 60_000);
    await view.client.room("general").waitFor();
    for (const name of ["Check again", "Sign in to join"]) {
      if (await page.getByRole("button", {name, exact: true}).count()) throw new Error("A restart must sign nobody out");
    }
  }
  // Only the windows reach the sign-in service this way.
  if (host.issuer.received.length !== asked) throw new Error("No window may ask the sign-in service");
}
