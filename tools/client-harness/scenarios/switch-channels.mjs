/* global document, MutationObserver, Node -- evaluated in the page */
import assert from "node:assert/strict";

export const title = "Switch text channels without stale rows or a misplaced composer";

async function seed(operator, channel) {
  const path = `/api/v10/channels/${channel.id}/messages`;
  const headers = {authorization: "Bearer " + operator.token, "content-type": "application/json"};
  async function write(method, suffix, body) {
    const payload = method === "POST" ? {...body, enforce_nonce: true} : body;
    const response = await operator.request("seed", path + suffix, {method, headers, body: payload && JSON.stringify(payload)});
    assert.equal(response.status, method === "DELETE" ? 204 : 200, `History setup: ${method} ${suffix}`);
    if (method !== "DELETE") return response.json();
  }
  const parent = await write("POST", "", {content: "Removed channel-switch parent", nonce: "switch-parent"});
  const reply = await write("POST", "", {
    content: "Orphaned channel-switch reply", nonce: "switch-orphan",
    message_reference: {channel_id: channel.id, message_id: parent.id}
  });
  await write("DELETE", "/" + parent.id);
  const fixture = (await operator.history(channel.id)).at(-1);
  const edited = await write("POST", "", {
    content: "Unedited channel-switch reply", nonce: "switch-edit",
    message_reference: {channel_id: channel.id, message_id: fixture.id}
  });
  await write("PATCH", "/" + edited.id, {content: "Edited channel-switch reply"});
  return {parent, reply, edited, fixture};
}

export async function run({client, operators: [operator]}) {
  const {page} = client;
  const {channels} = await operator.guild();
  const rooms = Object.fromEntries(["general", "nintendo", "sega"].map(name => [name, channels.find(channel => channel.name === name)]));
  const {parent, reply, edited, fixture} = await seed(operator, rooms.general);
  const histories = Object.fromEntries(await Promise.all(Object.entries(rooms).map(async ([name, channel]) =>
    [name, (await operator.history(channel.id)).reverse()])));

  // Hold the gateway response where both Chromium's bridge and Vesktop's
  // native transport read it. The server has answered before we move on.
  const gate = Promise.withResolvers();
  let held = false;
  const request = operator.request;
  operator.request = async (via, path, options) => {
    const response = await request(via, path, options);
    if (!held && via === "desktop" && (options.method ?? "GET") === "GET" &&
      path.split("?")[0] === `/api/v10/channels/${rooms.nintendo.id}/messages`) {
      assert.equal(response.status, 200, "The held history response must succeed");
      const body = await response.arrayBuffer();
      held = true;
      await gate.promise;
      return new Response(body, {status: response.status, headers: response.headers});
    }
    return response;
  };

  const selected = () => page.locator('.ic-channel[class*="modeSelected"]').allInnerTexts();
  const composer = page.locator(".ic-composer").getByRole("textbox");
  const draft = () => composer.evaluate(element => (element.value ?? element.innerText).trim());
  // The draft with every space and line break. An emoji is a picture in Discord's editor.
  const exact = () => composer.evaluate(box => {
    const read = node => {
      if (node.nodeType === Node.TEXT_NODE) return node.data.replaceAll("\uFEFF", "");
      const picture = node.dataset.slateVoid && node.querySelector("img");
      return picture ? picture.alt : [...node.childNodes].map(read).join("");
    };
    return [...box.querySelectorAll(':scope > [data-slate-node="element"]')].map(read).join("\n");
  });
  const kept = "  Draft for general, @everyone 🎉\nsecond line  ";
  const shown = text => text.replace("🎉", ":tada:");
  const rowIds = () => page.locator(".ic-rows > li").evaluateAll(rows => rows.map(row => row.id));
  const text = value => value.replace(/\p{Extended_Pictographic}/gu, "").trim();
  const verifyComposer = async name =>
    assert.match(await composer.getAttribute("aria-label"), new RegExp(`^Message #${name}(?: |$)`));
  async function verify(name) {
    await client.eventually(selected, [name], `Only #${name} must be marked selected`);
    await verifyComposer(name);
    await client.eventually(rowIds, histories[name].map(message => "ic-post-" + message.intercord_id),
      `#${name} must show exactly its messages in chronological order`);
    for (const message of histories[name]) {
      const row = page.locator(`[id="ic-post-${message.intercord_id}"]`);
      const content = await row.locator('[id^="message-content-"]:not(.ic-quote *)').first().innerText();
      assert.ok(content.includes(text(message.content)),
        `#${name} message ${message.intercord_id} must show ${JSON.stringify(message.content)}, got ${JSON.stringify(content)}`);
    }
  }

  await client.discordChannel();
  await client.open();
  await verify("general");
  const editedRow = page.locator(`[id="ic-post-${edited.intercord_id}"]`);
  await editedRow.locator(".ic-quote").getByText(fixture.content, {exact: true}).waitFor();
  await editedRow.getByText("(edited)", {exact: true}).waitFor();
  const orphan = page.locator(`[id="ic-post-${reply.intercord_id}"] .ic-quote`);
  assert.match(await orphan.innerText(), /original message was deleted|message deleted/i, "The reply must show a deleted parent");
  assert.equal(await client.row(parent.content).count(), 0);
  await composer.click();
  const [first, second] = kept.split("\n");
  await page.keyboard.type(first);
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type(second);
  await client.eventually(exact, shown(kept), "The typed draft must be visible before leaving #general");

  // A final snapshot can miss a stale flash. Audit every committed DOM update
  // through the switch and the release, using the channel title as the scope.
  const mismatches = await page.evaluateHandle(expected => {
    const community = document.querySelector(".ic-community");
    const mismatches = new Set();
    const inspect = () => {
      const name = community.querySelector(".ic-channel-title bdi")?.textContent;
      for (const row of community.querySelectorAll(".ic-rows > li")) {
        if (expected[name] && !expected[name].includes(row.id)) mismatches.add(`#${name} showed ${row.id}`);
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(community, {subtree: true, childList: true, characterData: true, attributes: true});
    return {observer, mismatches};
  }, Object.fromEntries(Object.entries(histories).map(([name, messages]) =>
    [name, messages.map(message => "ic-post-" + message.intercord_id)])));
  try {
    await client.room("nintendo").click();
    await client.eventually(() => held, true, "#nintendo's history answer must be held back");
    await client.eventually(selected, ["nintendo"], "The slow channel must be marked selected");
    await verifyComposer("nintendo");
    assert.deepEqual(await rowIds(), [], "The previous channel's rows must disappear while history is pending");
    assert.equal(await draft(), "", "The slow channel must not inherit the previous draft");

    await client.openRoom("sega");
    await verify("sega");
    assert.equal(await draft(), "", "#sega must not show the draft of #general");
    gate.resolve();
    // A new exchange and render in #sega follow delivery of the held answer.
    const sent = "A new Sega message after releasing Nintendo";
    await client.write(sent);
    await client.row(sent).waitFor();
    histories.sega = (await operator.history(rooms.sega.id)).reverse();
    const newest = histories.sega.at(-1);
    assert.equal(newest.content, sent, "The composer must send to the selected channel");
    const flashes = await mismatches.evaluate(({observer, mismatches}, allowed) => {
      observer.disconnect();
      return [...mismatches].filter(line => line !== allowed);
    }, "#sega showed ic-post-" + newest.intercord_id);
    assert.deepEqual(flashes, [], "Messages must never flash into a different channel");
    await verify("sega");

    await client.openRoom("nintendo");
    await verify("nintendo");
    assert.equal(await draft(), "", "#nintendo must not show the draft of #general");
    await client.openRoom("general");
    await verify("general");
    await client.eventually(exact, shown(kept), "#general must show its kept draft again, unchanged");

    // Typing into the restored draft, also with an input method, must not move the cursor or repeat text.
    await composer.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("XY");
    const ime = await page.context().newCDPSession(page);
    await ime.send("Input.imeSetComposition", {text: "にほ", selectionStart: 2, selectionEnd: 2});
    await ime.send("Input.insertText", {text: "日本"});
    await ime.detach();
    const edited = kept.replace("line", "lineXY日本");
    await client.eventually(exact, shown(edited), "Text must go in once, where the cursor is");

    // Hold each send, leave and return, then answer: first with a failure, then for real.
    const passThrough = operator.request;
    for (const fails of [true, false]) {
      const answer = Promise.withResolvers();
      let sending = false;
      operator.request = async (via, path, options) => {
        if (sending || options.method !== "POST" || !path.endsWith(`${rooms.general.id}/messages`)) return passThrough(via, path, options);
        sending = true;
        await answer.promise;
        return fails ? new Response("{}", {status: 500}) : passThrough(via, path, options);
      };
      await composer.click();
      await page.keyboard.press("Enter");
      await client.eventually(() => sending, true, "Enter must send the draft");
      await client.openRoom("sega");
      await client.openRoom("general");
      await client.eventually(exact, shown(edited), "A draft on its way must still show");
      answer.resolve();
      if (fails) await page.getByText("Couldn’t confirm delivery.").waitFor();
      await client.eventually(exact, fails ? shown(edited) : "", fails ? "A failed send must keep the text" : "A sent draft must leave the box empty");
    }
    await client.openRoom("sega");
    await client.openRoom("general");
    assert.equal(await exact(), "", "A sent draft must stay gone after a switch");
    // The gateway trims the ends of a message. Everything between them must arrive as typed.
    const posted = (await operator.history(rooms.general.id)).map(message => message.content);
    assert.equal(posted.filter(content => content.trim() === edited.trim()).length, 1, "The draft must be sent once, as typed");
  } finally {
    gate.resolve();
    await mismatches.evaluate(({observer}) => observer.disconnect());
    await mismatches.dispose();
    operator.request = request;
  }
}
