/* global window */
// The page half of the stand-in. Every track it opens is in one registry.
export function createSharing(native) {
  const tracks = new Set();
  const keep = stream => {
    for (const track of stream.getTracks()) tracks.add(track);
    return stream;
  };
  const stop = () => {
    for (const track of tracks) track.stop();
  };
  window.addEventListener("pagehide", () => stop());
  native.onUnload(() => stop());

  return {
    tracks,
    stop,
    microphone: async () => keep(await navigator.mediaDevices.getUserMedia({audio: true})),
    camera: async () => keep(await navigator.mediaDevices.getUserMedia({video: true})),
    async screen(event) {
      if (event.isTrusted) await native.arm();
      return keep(await navigator.mediaDevices.getDisplayMedia({video: true}));
    }
  };
}
