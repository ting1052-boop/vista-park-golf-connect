/* eslint-disable @typescript-eslint/no-require-imports */
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("standbyAgent", {
  input: () => ipcRenderer.send("standby-input"),
  dismiss: () => ipcRenderer.send("standby-dismiss"),
  onState: (callback) => ipcRenderer.on("standby-state", (_event, value) => callback(value))
});
