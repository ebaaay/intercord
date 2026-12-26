/* global window, RTCPeerConnection */
// TEST ONLY. The least voice code that can join, mute and leave. The plugin's voice engine (15F) replaces this part.
export const stub = true;

function installClient() {
    const wire = window.voiceWire;
    const send = frame => wire.send(JSON.stringify({ version: 1, ...frame }));
    let connection = null;
    let microphone = null;

    function close() {
        connection?.close();
        connection = null;
        microphone?.getTracks().forEach(track => track.stop());
        microphone = null;
    }

    window.voiceClient = {
        async join(channel) {
            close();
            const next = type => new Promise((resolve, reject) => {
                wire.onmessage = text => {
                    const frame = JSON.parse(text);
                    if (frame.type === type) resolve(frame);
                    else reject(new Error(`expected ${type}, got ${frame.type} ${frame.code ?? ""}`));
                };
            });
            const ready = next("ready");
            send({ type: "join", channel_id: channel, seat: "publish" });
            const { ice_servers: iceServers } = await ready;
            microphone = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
            });
            const peer = connection = new RTCPeerConnection({ iceServers, iceTransportPolicy: "relay", bundlePolicy: "max-bundle" });
            peer.addTransceiver(microphone.getAudioTracks()[0], { direction: "sendonly" });
            for (let slot = 0; slot < 2; slot += 1) peer.addTransceiver("audio", { direction: "recvonly" });
            const gathered = new Promise(resolve => {
                peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === "complete") resolve(); };
            });
            await peer.setLocalDescription();
            await gathered;
            const answer = next("answer");
            send({ type: "offer", sdp: peer.localDescription.sdp });
            const connected = new Promise((resolve, reject) => {
                peer.onconnectionstatechange = () => {
                    if (peer.connectionState === "connected") resolve();
                    if (peer.connectionState === "failed") reject(new Error("the media connection failed"));
                };
            });
            await peer.setRemoteDescription({ type: "answer", sdp: (await answer).sdp });
            await connected;
        },
        async setMuted(muted) {
            for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
            send({ type: "mute", muted });
        },
        async leave() {
            send({ type: "leave" });
            close();
        }
    };
}

export default () => `(${installClient})()`;
