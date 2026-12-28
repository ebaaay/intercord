import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "A signed-in member sees the host's channels and members, chats live, and signs out";

export async function run({client, session, operators: [operator]}) {
  const {page} = client;
  const button = name => page.getByRole("button", {name, exact: true});
  const click = (locator, label) => locator.click().catch(() => { throw new Error(label); });
  const discord = await client.discordChannel();
  await client.pin().click();
  await click(button("Sign in to join"), "The community must offer sign-in before joining");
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
  await click(button("Join community"), "A signed-in visitor must be able to join as a member");
  await client.room("general").waitFor();

  const directory = await operator.owner.directory();
  assert.equal(directory.members.length, 2, "Two distinct members must have joined");
  const visible = directory.channels.filter(({id}) => id !== operator.hidden).map(({name}) => name);
  assert.deepEqual(visible, ["general", "arcade-fixture"], "The host must publish two channels in position order");
  const body = page.locator("body");
  const checkHidden = async () => {
    const html = await body.innerHTML();
    assert.ok(![operator.hidden, operator.hiddenName].some(text => html.includes(text)), "The denied channel's name and ID must be absent from the page");
  };
  await checkHidden();
  await client.eventually(() => client.rooms(), visible, "The page must follow the host's channel order");
  const names = directory.members.map(({name}) => name).sort(new Intl.Collator(undefined, {sensitivity: "base", numeric: true}).compare);
  await client.eventually(() => page.locator(".ic-members [data-ic-member] bdi").allTextContents(), names,
    "The page must show both members from the host in display order");

  const select = async name => {
    await client.room(name).click();
    await page.getByRole("log", {name: "Messages in " + name}).waitFor();
  };
  const own = "Vesktop member fixture post", live = "Vesktop member fixture live reply";
  const notices = operator.events;
  const channelNotice = (from, kind) => notices.slice(from).find(({op, channel}) => op === kind && channel === operator.second);
  const watched = from => client.eventually(() => !!channelNotice(from, "watching"), true,
    "The gateway must accept a live watch on the selected channel");
  const opened = notices.length;
  await select("arcade-fixture");
  await watched(opened);
  const firstPost = notices.length;
  await client.write(own);
  await client.row(own).waitFor();
  await client.eventually(() => !!channelNotice(firstPost, "message"), true, "The gateway must store and announce the member's own post");
  await select("general");
  assert.equal(await client.row(own).count(), 0, "The post must belong to the second channel");
  const switched = notices.length;
  const switchRequests = operator.received.length;
  const history = (from, to) => operator.received.slice(from, to).filter(({via, method, path}) =>
    via === "desktop" && method === "GET" && path.split("?", 1)[0].endsWith(`/channels/${operator.second}/messages`));
  await page.clock.install();
  await select("arcade-fixture");
  await client.row(own).waitFor();
  await watched(switched);
  await client.eventually(() => {
    const reads = history(switchRequests);
    return reads.length >= 2 && reads.every(({status}) => status === 200);
  }, true, "The selected channel must finish its initial and live-watch history reads");

  // Pause renderer timers before sending. Only a socket notice can trigger the next read.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  try {
    // A read queued while switching can still be crossing IPC when the clock pauses.
    let count = -1, quietSince;
    await client.eventually(() => {
      const reads = history(switchRequests);
      if (reads.length !== count || reads.some(({status}) => status === "no answer")) quietSince = Date.now();
      count = reads.length;
      return Date.now() - quietSince >= 250;
    }, true, "The history requests from switching channels must settle before the live post");
    const from = notices.length;
    const postedAfter = operator.received.length;
    const posted = await operator.post(operator.second, live);
    assert.equal(posted.authorId, operator.owner.memberId);
    const messageNotice = () => channelNotice(from, "message");
    await client.eventually(() => !!messageNotice(), true,
      "The gateway must announce the other member's post over the socket");
    const beforeNotice = messageNotice().requests;
    assert.equal(history(postedAfter, beforeNotice).length, 0, "No history read may start before the live notice");
    await client.eventually(() => history(beforeNotice).some(({status}) => status === 200), true,
      "The live notice must trigger a history read while polling is paused", 10_000);
    await client.eventually(() => client.row(live).count(), 1, "The other member's live post must appear without switching channels");
  } finally {
    await page.clock.resume();
  }
  assert.equal(await client.row(own).count(), 1, "The member's own post must appear exactly once");
  assert.equal(await client.row(live).count(), 1, "The other member's post must appear exactly once");
  await checkHidden();

  await click(button("User Settings"), "Discord must open User Settings");
  await click(page.getByText("Intercord", {exact: true}), "User Settings must offer the Intercord panel");
  await click(button("Sign out of " + directory.name), "Intercord settings must offer sign-out from the joined community");
  await page.getByText(`Signed out of ${directory.name} on this device.`, {exact: false}).waitFor()
    .catch(() => { throw new Error("Intercord settings must report sign-out"); });
  await page.keyboard.press("Escape");
  await page.getByRole("region", {name: "Signed-in communities"}).waitFor({state: "hidden"});
  await client.leaveThroughDiscord();
  await client.closed(discord, "Closing Settings must let the test return to the Discord conversation");
  await client.pin().click();
  await button("Sign in to join").waitFor()
    .catch(() => { throw new Error("Reopening the community after sign-out must offer sign-in again"); });
  assert.equal(await page.locator(".ic-composer").count(), 0, "The signed-out page must have no community composer");
  const html = await body.innerHTML();
  assert.ok(!html.includes(own) && !html.includes(live), "The signed-out page must contain neither message");
}
