/* global window, RTCPeerConnection */
// TEST ONLY. The least voice code that can join, mute and leave. The plugin's voice engine (15F) replaces this part.
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export const stub = true;

async function installClient(decoder) {
    const { parseVoiceSignalJson, MAX_VOICE_SLOTS } = await import(decoder);
    let call = null;

    // Every end stops capture and closes the connection first.
    function end(ended, reason) {
        if (!ended || ended.over) return;
        ended.over = true;
        if (call === ended) call = null;
        ended.microphone?.getTracks().forEach(track => track.stop());
        ended.peer?.close();
        ended.wire.close();
        ended.fail(new Error(`the call ended: ${reason}`));
    }

    window.voiceClient = {
        async join(channel) {
            end(call, "joined again");
            const joined = call = { wire: window.voiceWire.open(), sent: 0, received: 0, over: false };
            const failed = new Promise((_, reject) => { joined.fail = reject; });
            failed.catch(() => {});
            const frames = {};
            const next = type => Promise.race([failed, new Promise(resolve => { frames[type] = resolve; })]);
            joined.send = (type, fields) => joined.wire.send(JSON.stringify({ version: 1, seq: joined.sent += 1, type, ...fields }));
            joined.wire.onclose = () => end(joined, "the connection closed");
            joined.wire.onmessage = text => {
                try {
                    const frame = parseVoiceSignalJson(text, "gateway", joined.received += 1);
                    if (frame.type === "closed") end(joined, frame.reason);
                    else frames[frame.type]?.(frame);
                } catch (error) { end(joined, error.message); }
            };

            const ready = next("ready");
            joined.send("join", { channel_id: channel, seat: "publish", muted: false, deafened: false, takeover: true, resume: false });
            const { turn } = await ready;
            const microphone = joined.microphone = await window.navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
            });
            const peer = joined.peer = new RTCPeerConnection({
                iceServers: [{ urls: turn.urls, username: turn.username, credential: turn.credential }],
                iceTransportPolicy: "relay", bundlePolicy: "max-bundle"
            });
            peer.addTransceiver(microphone.getAudioTracks()[0], { direction: "sendonly" });
            for (let slot = 0; slot < MAX_VOICE_SLOTS; slot += 1) peer.addTransceiver("audio", { direction: "recvonly" });
            const connected = new Promise((resolve, reject) => {
                peer.onconnectionstatechange = () => {
                    if (peer.connectionState === "connected") resolve();
                    if (peer.connectionState === "failed") reject(new Error("the media connection failed"));
                };
            });
            connected.catch(() => {});
            // Candidates follow the offer. Waiting for all of them would take ten seconds where UDP is blocked.
            const offered = peer.createOffer();
            const waiting = [];
            let sent = false;
            const sendCandidate = ({ candidate, sdpMid }) => joined.send("candidate", { candidate, sdp_mid: sdpMid });
            peer.onicecandidate = ({ candidate }) => {
                if (!candidate?.candidate || joined.over) return;
                if (sent) sendCandidate(candidate);
                else waiting.push(candidate);
            };
            const offer = await offered;
            await peer.setLocalDescription(offer);
            const answer = next("answer");
            joined.send("offer", { sdp: offer.sdp });
            sent = true;
            waiting.forEach(sendCandidate);
            await peer.setRemoteDescription({ type: "answer", sdp: (await answer).sdp });
            await Promise.race([connected, failed]);
        },
        async setMuted(muted) {
            if (!call) throw new Error("not in a call");
            for (const track of call.microphone.getAudioTracks()) track.enabled = !muted;
            call.send("mute", { muted });
        },
        async leave() {
            call?.send("leave");
            end(call, "left");
        }
    };
}

export default async () => {
    const source = stripTypeScriptTypes(await readFile(new URL("../../../apps/vencord/plugin/voiceSignal.ts", import.meta.url), "utf8"));
    const decoder = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
    return `await (${installClient})(${JSON.stringify(decoder)});`;
};
