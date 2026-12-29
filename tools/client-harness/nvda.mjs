import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {loadTransport} from "./lib/bridge.mjs";
import {build} from "./lib/build.mjs";
import {cache, pluginDirectory} from "./lib/config.mjs";
import {failUnlessFinished} from "./lib/finish.mjs";
import {Assets} from "./lib/network.mjs";
import {runScenario} from "./lib/scenarios.mjs";
import {openDiscord} from "./lib/session.mjs";

const finish = failUnlessFinished(process);
const logfile = process.env.INTERCORD_NVDA_LOG;
assert.ok(process.platform === "win32" && logfile, "Run nvda.ps1 on disposable hosted Windows");
const incoming = "A new fixture message for NVDA";
const existing = "An earlier fixture message for NVDA";
const speech = async () => (await readFile(logfile, "utf8")).split(/\r?\n/).filter(line => line.startsWith("Speaking "));

const outcome = await runScenario({
  name: "nvda", title: "NVDA speech in Discord's web app with the desktop bridge", hosts: ["intercord.test"],
  extend: methods => ({
    async history(...args) {
      const history = await methods.history(...args);
      // The lab shares one guest identity. Present this fixture post as a different author.
      if (!Array.isArray(history)) return history;
      const author = history.find(message => message.authorId !== "guest");
      if (author) for (const message of history) {
        if (message.content === incoming) message.authorId = author.authorId;
      }
      return history;
    }
  }),
  async run({client, bridge, operators: [operator]}) {
    const {page} = client;
    const before = await client.discordChannel();
    await page.bringToFront();
    const failures = [];
    async function hear(label, action, expected) {
      const offset = (await speech()).length;
      await action();
      const spoken = async () => (await speech()).slice(offset);
      try {
        await client.eventually(async () => {
          const text = (await spoken()).join(" ");
          return expected.every(pattern => pattern.test(text));
        }, true, label, 4000);
      } catch {
        failures.push(label + " expected " + expected.join(", "));
      }
      console.log(label, await spoken());
    }

    await operator.post("nintendo", existing);
    await hear("Community shortcut name and role", () => client.pin().focus(), [/First pin/i, /tree view/i]);
    await client.pin().press("Enter");
    await client.rows.first().waitFor();
    await hear("Selected channel", async () => {
      await client.room("nintendo").click();
      await client.row(existing).waitFor();
      await client.room("nintendo").locator("[data-list-item-id]").focus();
    }, [/nintendo/i, /\bselected\b|current page/i]);
    const article = client.row(existing).getByRole("article");
    await hear("Read the message", () => article.focus(), [new RegExp(existing, "i")]);
    await hear("Message menu", async () => {
      await article.press("Shift+F10");
      await client.menu.waitFor();
      await page.keyboard.press("ArrowDown");
    }, [/menu/i, /edit message|copy text|reply/i]);
    await client.closeMenu();
    await hear("Incoming message without moving focus", async () => {
      await operator.post("nintendo", incoming);
      await client.row(incoming).waitFor();
      await page.locator(".ic-announcements").getByText(incoming).waitFor({state: "attached"});
    }, [new RegExp(incoming, "i")]);
    await hear("Composer name and role", () => client.composer.focus(), [/message.*nintendo/i, /edit/i]);
    bridge.faults.dropAcknowledgements = 1;
    await hear("Delivery error", async () => {
      await client.write("NVDA fixture send");
      await page.getByRole("button", {name: "Retry", exact: true}).waitFor();
    }, [/confirm delivery/i]);
    await page.getByRole("button", {name: "Retry", exact: true}).click();
    await client.row("NVDA fixture send").waitFor();
    await hear("Discord conversation restored", async () => {
      await client.composer.press("Escape");
      await client.closed(before, "Escape returns to Discord");
    }, [/message.*invented-channel/i, /edit/i]);
    assert.equal(failures.length, 0, failures.join("\n"));
  }
}, {assets: new Assets(join(cache, "assets")), build: await build(pluginDirectory), transport: await loadTransport(pluginDirectory),
  desktop: options => openDiscord({...options, headed: true})});
console.log(outcome);
finish(outcome.passed);
