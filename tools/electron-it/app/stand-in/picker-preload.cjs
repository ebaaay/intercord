/* global document */
const {ipcRenderer} = require("electron");

document.addEventListener("DOMContentLoaded", async () => {
  const names = await ipcRenderer.invoke("sources");
  for (const [index, name] of [...names.entries(), [-1, "Cancel"]]) {
    const button = document.createElement("button");
    button.textContent = name;
    button.dataset.source = index;
    button.addEventListener("click", event => {
      if (event.isTrusted) ipcRenderer.send("choose", index);
    });
    document.body.append(button);
  }
});
