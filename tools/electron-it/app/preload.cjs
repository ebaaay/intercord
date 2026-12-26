const {contextBridge, ipcRenderer} = require("electron");

contextBridge.exposeInMainWorld("native", {
  arm: () => ipcRenderer.invoke("stand-in:arm"),
  onUnload: callback => void ipcRenderer.on("stand-in:unload", () => callback()),
  hidden: states => ipcRenderer.send("bed:hidden", states)
});
