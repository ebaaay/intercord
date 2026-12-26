const {contextBridge, ipcRenderer} = require("electron");

contextBridge.exposeInMainWorld("native", {
  // The picker's own messages. Vencord gives a plugin a similar bridge.
  invoke: (name, ...args) => ipcRenderer.invoke("picker:" + name, ...args),
  on: (name, callback) => void ipcRenderer.on("picker:" + name, (_event, ...args) => callback(...args)),
  hidden: states => ipcRenderer.send("bed:hidden", states)
});
