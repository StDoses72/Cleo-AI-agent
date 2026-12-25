const {contextBridge,ipcRenderer}=require("electron");
contextBridge.exposeInMainWorld("lab",{
  action:(name,value)=>ipcRenderer.send("race:action",name,value),
  listen:cb=>ipcRenderer.on("race:update",(_e,data)=>cb(data))
});
