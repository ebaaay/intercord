// The ways between the clients and the host: a changed client, TLS, a change of network, and the relay or the SFU ending.
import { addCable, blockPort, blockUdp, moveClient, PLACES } from "./net.mjs";
import { createAuthority, trustInNode, TURN_NAME } from "./tls.mjs";
import { sleep, until } from "./util.mjs";

export function networkChecks(kit) {
    const { browsers, fail, faults, hears, join, live, recovers, sfu, signaling, state, TONE, transport, turn, waitForSilence, work } = kit;
    const hearing = (who, tones, ms = 6000) => until(`${who} hearing ${tones.join(" and ") || "nothing"}`, ms, () => hears(who, tones));
    const leave = who => browsers[who].run("await window.voiceClient.leave()");
    const everybodyOut = () => Promise.all(["a", "b", "c"].map(leave));
    const offered = who => browsers[who].run("return window.voiceProbe.offered()");
    async function both() {
        await Promise.all([join("a"), join("b")]);
        await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
    }
    async function relayed(who, protocol) {
        const { type, protocol: used } = await transport(who);
        if (type !== "relay" || used !== protocol) fail(`${who} is connected through ${type} over ${used}, not relay over ${protocol}`);
    }

    return {
        async a_client_offering_direct_candidates_stays_relayed() {
            await everybodyOut();
            const window = signaling().window("a");
            const before = window.direct;
            // Without the plugin's main process, which would stop it, and with a cable straight to the SFU.
            const restore = window.changeClient();
            const unplug = addCable(PLACES.a, turn().sfu);
            await browsers.a.run("window.voiceProbe.policy = 'all'");
            if (faults.nothing) await sfu().restartFor(PLACES.a.address);
            try {
                await join("a");
                // Long enough to move to a better pair.
                await sleep(4000);
                const { candidates } = await offered("a");
                if (!candidates.some(text => / typ host/.test(text)) || window.direct === before) fail("a offered no address of its own, so this shows nothing");
                const { type } = await transport("a");
                if (type !== "relay") fail(`the changed client is connected through ${type}`);
                await Promise.all([join("b"), sleep(0)]);
                await Promise.all([hearing("a", [TONE.b]), hearing("b", [TONE.a])]);
                return `${candidates.length} candidates, ${window.direct - before} of its own sent to the host, a cable to the SFU, and still relay`;
            } finally {
                await leave("a");
                await browsers.a.run("window.voiceProbe.policy = null");
                unplug();
                restore();
                if (faults.nothing) await sfu().restartFor();
            }
        },

        async a_call_works_over_turn_with_tls_on_tcp() {
            await everybodyOut();
            const open = [blockUdp(PLACES.a), blockPort(PLACES.a, 3478)];
            const { authority } = turn();
            const wrong = {
                "from an unknown authority": () => createAuthority(`${work}/stranger`, "stranger").sign(TURN_NAME),
                "for another name": () => authority.sign("other.intercord.test"),
                "that is over": () => authority.sign(TURN_NAME, { days: -1, file: "over" })
            };
            const serve = async certificate => {
                turn().useCertificate(certificate);
                await turn().kill();
                await turn().start();
            };
            try {
                await both();
                await relayed("a", "tls");
                for (const [what, certificate] of Object.entries(wrong)) {
                    await everybodyOut();
                    await serve((faults.nothing ? () => authority.sign(TURN_NAME) : certificate)());
                    const outcome = await Promise.race([join("a").then(() => "connected", () => "refused"), sleep(6000).then(() => "no connection")]);
                    const { candidates } = await offered("a");
                    if (outcome === "connected" || candidates.length) fail(`a used a relay with a certificate ${what}`);
                }
                await everybodyOut();
                await serve(authority.sign(TURN_NAME));
                await both();
                await relayed("a", "tls");
                return `relay over tls with only port 5349 open. No relay with a certificate ${Object.keys(wrong).join(", ")}`;
            } finally {
                for (const undo of open) undo();
            }
        },

        async a_network_change_keeps_the_call() {
            await everybodyOut();
            await both();
            const before = await Promise.all([transport("a"), transport("b")]);
            const { sockets, line } = signaling().window("a");
            const count = sockets.length;
            const was = (await offered("a")).candidates.length;
            await browsers.a.run(`const { connection } = window.voiceProbe.peers.at(-1);
                window.moved = [];
                const from = performance.now(), note = what => window.moved.push(what + " " + ((performance.now() - from) / 1000).toFixed(1) + " s");
                connection.addEventListener("connectionstatechange", () => note(connection.connectionState));
                connection.addEventListener("signalingstatechange", () => { if (connection.signalingState === "have-local-offer") note("new offer"); });`);
            // Another network with another address, and the old one is gone. The signaling breaks with it.
            const back = moveClient(PLACES.a);
            line.cut();
            try {
                if (faults.nothing) back.unplug();
                // Both tones while the packets of a call cross the new network. Chromium stretches the last sound of the old one.
                const took = await until("both tones over the new network", 25_000, async () => {
                    const then = back.packets();
                    await sleep(1300);
                    const crossed = back.packets().map((packets, index) => packets - then[index]);
                    const heard = await Promise.all([hears("a", [TONE.b]), hears("b", [TONE.a])]);
                    return Math.min(...crossed) > 40 && heard.every(value => value === true) || `${crossed.join(" and ")} packets each way, a hears ${heard[0]}, b hears ${heard[1]}`;
                });
                const after = await Promise.all([transport("a"), transport("b")]);
                if (after.some(({ peers }, index) => peers !== before[index].peers)) fail("somebody had to join again");
                if (sockets.slice(count).some(({ joined }) => joined !== "resume")) fail("a asked for a new seat instead of its own");
                if (await live("a") !== 1) fail("a has not exactly one open microphone");
                if ((await offered("a")).candidates.length <= was) fail("a gathered no new relay");
                return `from ${PLACES.a.address} to ${back.address}: both tones over the new network within ${took} ms, with the same seat and the same connections (${(await browsers.a.run("return window.moved")).join(", ")})`;
            } finally {
                back();
                await everybodyOut();
            }
        },

        client_reconnects_by_itself_after_an_sfu_restart: () => recovers("the SFU", sfu()),
        client_reconnects_by_itself_after_a_coturn_restart: () => recovers("coturn", turn()),

        async a_call_works_through_https_with_a_checked_certificate() {
            await everybodyOut();
            const { authority } = turn();
            const host = "intercord.test";
            const wrong = {
                "from an unknown authority": () => createAuthority(`${work}/stranger`, "stranger").sign(host),
                "for another name": () => authority.sign("other.intercord.test"),
                "that is over": () => authority.sign(host, { days: -1, file: "over-host" })
            };
            trustInNode(authority);
            const stop = await signaling().serveHttps(authority.sign(host));
            try {
                await signaling().createWindow("a", undefined, { https: true });
                await both();
                const { line, sockets } = signaling().window("a");
                line.cut();
                const count = sockets.length;
                await until("a resuming its seat through HTTPS", 6000, () => sockets.length > count && sockets.at(-1).resumed === true);
                await hearing("b", [TONE.a]);
                for (const [what, certificate] of Object.entries(wrong)) {
                    await leave("a");
                    await signaling().serveHttps((faults.nothing ? () => authority.sign(host) : certificate)());
                    if (await join("a").then(() => true, () => false)) fail(`a used a host with a certificate ${what}`);
                    await leave("a");
                    await waitForSilence("b");
                    // With a good one again the same sign-in gets in, so it was the certificate.
                    await signaling().serveHttps(authority.sign(host));
                    await join("a").catch(error => fail(`no call with a good certificate after one ${what}: ${error.message.split("\n")[0]}`));
                    await hearing("b", [TONE.a]);
                }
                return `the plugin's own route on port 443 and the nginx of deploy/web: a call and a resumed seat. No call with a certificate ${Object.keys(wrong).join(", ")}`;
            } finally {
                await leave("a");
                await stop();
                await signaling().createWindow("a");
            }
        },

        async a_silent_member_keeps_the_call() {
            await everybodyOut();
            await both();
            const before = await Promise.all([transport("a"), transport("b")]);
            await browsers.a.run("await window.voiceClient.setMuted(true)");
            try {
                // The SFU gives up a seat after about 15 seconds without a packet.
                if (faults.nothing) await sfu().kill();
                await sleep(20_000);
                await hearing("a", [TONE.b]).catch(error => fail(error.message));
            } finally {
                await browsers.a.run("await window.voiceClient.setMuted(false)");
                if (faults.nothing) await sfu().start();
            }
            await hearing("b", [TONE.a]);
            const after = await Promise.all([transport("a"), transport("b")]);
            if (after.some(({ peers }, index) => peers !== before[index].peers)) fail("somebody had to join again");
            if ((await state("a")).phase !== "connected") fail("a lost its seat");
            return "muted for 20 s, and both tones at once afterwards on the same connections";
        }
    };
}

export function networkFaults({ faults, staysDown, sfu, turn }) {
    const set = () => {
        faults.nothing = true;
        return () => { delete faults.nothing; };
    };
    return [
        ["a_client_offering_direct_candidates_stays_relayed", "the SFU talks to the client itself", set, /the changed client is connected through (host|prflx)/],
        ["a_call_works_over_turn_with_tls_on_tcp", "the certificates are good", set, /a used a relay with a certificate from an unknown authority/],
        ["a_network_change_keeps_the_call", "the new network has no way out", set, /both tones over the new network did not happen/],
        ["client_reconnects_by_itself_after_an_sfu_restart", "the SFU stays down", () => staysDown(sfu())(), /no recovery/],
        ["client_reconnects_by_itself_after_a_coturn_restart", "coturn stays down", () => staysDown(turn())(), /no recovery/],
        ["a_call_works_through_https_with_a_checked_certificate", "the certificates are good", set, /a used a host with a certificate from an unknown authority/],
        ["a_silent_member_keeps_the_call", "the SFU stops", set, /a hearing 880 did not happen|lost its seat|join again/]
    ];
}
