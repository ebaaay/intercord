/* global document */
const {ipcRenderer} = require("electron");

ipcRenderer.on("picker:show", (_event, names) => {
  for (const [index, name] of [...names.entries(), [-1, "Cancel"]]) {
    const button = document.createElement("button");
    button.textContent = name;
    button.dataset.source = index;
    button.addEventListener("click", event => event.isTrusted && ipcRenderer.invoke("picker:choose", index));
    document.body.append(button);
  }
});
