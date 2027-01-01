import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {api, sessionOf} from "./audit-log.mjs";
import {startMemberOperator} from "./operator.mjs";
import {signIn, staysSignedIn} from "./sign-in.mjs";

export const title = "Two signed-in Vesktop windows go on after their host crashed, and removed members do not";
export const limit = 300_000;
export const operator = (host, options) => startMemberOperator(host, {...options, extraPeople: [
  ["charlie", {id: "810000000000000003", username: "charlie"}], ["dave", {id: "810000000000000004", username: "dave"}],
  ["erin", {id: "810000000000000005", username: "erin"}]]});

const draft = "Fixture text that nobody has sent yet";

export async function run({operators: [host], openSecond, ...owner}) {
  let stage = "sign-in";
  try {
    await verify();
  } catch (error) {
    const line = /member-host-restart\.mjs:(\d+):\d+/.exec(error.stack)?.[1];
    throw new Error(`Host restart, ${stage}${line ? " (line " + line + ")" : ""}: ${error.message.replaceAll("\n", " ").slice(0, 500)}`, {cause: error});
  }

  async function verify() {
    await signIn({...owner, operator: host, actor: "alice"});
    const second = await openSecond();
    await signIn({...second, operator: host, actor: "bob"});
    const views = [owner, second], [alice, bob] = views.map(view => view.client);
    // Three more members without a screen.
    const charlie = await host.openMember("charlie"), dave = await host.openMember("dave"), erin = await host.openMember("erin");
    const without = [charlie, dave, erin];
    const {members} = await host.owner.directory();
    const generation = id => members.find(member => member.id === id).generation;
    // "fixture owner" is what every client without a window is called here.
    const last = () => host.received.findLast(row => row.via === "fixture owner" && row.path.split("?")[0].endsWith("/directory")).headers.authorization;
    const bearers = [];
    for (const member of without) {
      await member.directory();
      bearers.push(last());
    }
    assert.equal(new Set(bearers).size, 3);

    async function talk(round) {
      for (const [from, to, name] of [[alice, bob, "Alice"], [bob, alice, "Bob"]]) {
        const text = `Fixture ${name} ${round}`;
        await from.write(text);
        // The other window hears of it over its live connection.
        await to.row(text).first().waitFor();
      }
    }
    stage = "before the crash";
    await talk("before the crash");
    const kept = views.map(({bridge: {via}}) => sessionOf(host, via));
    await bob.composer.click();
    await bob.page.keyboard.type(draft);
    host.rememberForumData(draft);

    stage = "crash";
    await staysSignedIn(host, views, async () => {
      assert.equal(await erin.signOut(), true);
      // One is kicked right before everything dies, the other one while nothing runs.
      const kick = {kind: "kick", target: charlie.memberId, generation: generation(charlie.memberId)};
      assert.deepEqual(await host.owner.moderate(kick, randomUUID()), {state: "done"});
      await host.crash(dave.memberId);
    });
    assert.equal((await bob.composer.innerText()).trim(), draft, "An unsent text must stay");
    for (const token of kept) assert.equal((await api(host, token, "/directory")).status, 200, "The same bearer must still be good");
    await bob.composer.press("Control+a");
    await bob.page.keyboard.press("Backspace");
    await talk("after the crash");

    stage = "removed members";
    assert.equal((await api(host, bearers[2], "/directory")).status, 401, "Signing out must outlive a crash");
    for (const [index, member] of [charlie, dave].entries()) {
      const refused = await api(host, bearers[index], "/directory");
      assert.equal(refused.status, 401, "A removed member's bearer must stay dead");
      assert.equal((await refused.json()).code, "kicked");
      await assert.rejects(member.directory(), {message: "Member access revoked"});
      assert.deepEqual(await member.status(), {state: "disconnected", reason: "kicked"});
    }
    const now = (await host.owner.directory()).members.map(({id}) => id);
    assert.ok([charlie, dave].every(({memberId}) => !now.includes(memberId)) && now.includes(erin.memberId), "Only the removed members may be gone");
  }
}
