/* global document, window */
// The page half of the stand-in. Every track it opens is in one registry.
export function createSharing(native) {
  const tracks = new Set();
  let visit = 0;

  // A request can finish after the user has left. Its tracks must end at once.
  async function open(request) {
    const started = visit;
    const stream = await request();
    for (const track of stream.getTracks()) tracks.add(track);
    if (started !== visit) {
      for (const track of stream.getTracks()) track.stop();
      throw new DOMException("Left before the request finished", "AbortError");
    }
    return stream;
  }
  function stop() {
    visit++;
    for (const track of tracks) track.stop();
    tracks.clear();
  }
  window.addEventListener("pagehide", () => stop());
  native.on("unload", () => stop());

  // Used only when the picker is part of the page.
  native.on("show", names => {
    const list = document.createElement("div");
    list.id = "picker";
    for (const [index, name] of [...names.entries(), [-1, "Cancel"]]) {
      const button = document.createElement("button");
      button.textContent = name;
      button.dataset.source = index;
      button.addEventListener("click", event => event.isTrusted && native.invoke("choose", index));
      list.append(button);
    }
    document.body.append(list);
  });
  native.on("hide", () => document.getElementById("picker")?.remove());

  const arm = () => native.invoke("arm");
  const media = navigator.mediaDevices;
  return {
    stop, arm,
    microphone: () => open(() => media.getUserMedia({audio: true})),
    camera: () => open(() => media.getUserMedia({video: true})),
    async screen(event) {
      if (event.isTrusted) await arm();
      return open(() => media.getDisplayMedia({video: true}));
    }
  };
}
