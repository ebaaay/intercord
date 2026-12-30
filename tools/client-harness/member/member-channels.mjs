import assert from "node:assert/strict";
import {discordScreen} from "./discord-screen.mjs";
import {signIn} from "./sign-in.mjs";
export {startMemberOperator as operator} from "./operator.mjs";

export const title = "A signed-in member sees the host's channels and members, chats live, and signs out";

export async function run({client, session, operators: [operator]}) {
  const {page} = client;
  const button = name => page.getByRole("button", {name, exact: true});
  const click = (locator, label) => locator.click().catch(() => { throw new Error(label); });
  const discord = await signIn({client, session, operator});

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
  assert.ok(names.includes("Starlight"), "The owner's display name must come through the sign-in service and the host");
  const picture = "https://cdn.discordapp.com/avatars/810000000000000001/0123456789abcdef0123456789abcdef.png?size=80";
  await client.eventually(() => page.locator(`.ic-members img[src="${picture}"]`).count(), 1,
    "The member list must show the owner's picture from Discord's picture server");

  const select = async name => {
    await client.room(name).click();
    await page.getByRole("log", {name: "Messages in " + name}).waitFor();
  };
  const own = "Vesktop member fixture post", live = "Vesktop member fixture live reply";
  const general = operator.messages("general");
  const seeded = await general.post("Vesktop fixture first general row");
  await general.edit(seeded.id, "Vesktop fixture edited general row");
  await operator.post("general", "Vesktop fixture second general row");
  const discordApi = await discordScreen(operator, client);
  await discordApi.sidebar();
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
  await discordApi.history("general");
  assert.equal(await client.row(own).count(), 0, "The post must belong to the second channel");
  const switched = notices.length;
  const switchRequests = operator.received.length;
  const history = (from, to) => operator.received.slice(from, to).filter(({via, method, path}) =>
    via === "desktop" && method === "GET" && path.split("?", 1)[0].endsWith(`/channels/${operator.second}/messages`));
  await page.clock.install();
  await select("arcade-fixture");
  await client.row(own).waitFor();
  await watched(switched);
  await discordApi.history(operator.second);
  const acceptedWatch = channelNotice(switched, "watching").requests;
  await client.eventually(() => {
    const reads = history(switchRequests);
    return reads.length >= 2 && reads.every(({status}) => status === 200) &&
      history(acceptedWatch).some(({status}) => status === 200);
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
    const early = history(postedAfter, beforeNotice);
    if (early.length) {
      const sent = operator.received[postedAfter].at;
      const reads = history(switchRequests, beforeNotice).map(({at, path, status}) => [at - sent, path.includes("since="), status]);
      const frames = notices.slice(switched).map(({op, kind, at}) => [op, kind, at - sent]);
      throw new Error(`No history read may start before the live notice (reads ${JSON.stringify(reads)}, frames ${JSON.stringify(frames)})`);
    }
    await client.eventually(() => history(beforeNotice).some(({status}) => status === 200), true,
      "The live notice must trigger a history read while polling is paused", 10_000);
    await client.eventually(() => client.row(live).count(), 1, "The other member's live post must appear without switching channels");
  } finally {
    await page.clock.resume();
  }
  assert.equal(await client.row(own).count(), 1, "The member's own post must appear exactly once");
  assert.equal(await client.row(live).count(), 1, "The other member's post must appear exactly once");
  assert.ok((await client.row(live).getAttribute("style")).includes(picture), "The owner's post must show the owner's picture");
  await checkHidden();
  await discordApi.history(operator.second, true);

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
