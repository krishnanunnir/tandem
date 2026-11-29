import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("harness", {
	info: () => ipcRenderer.invoke("harness:info") as Promise<{ port: number; token: string } | null>,
	pickWorkspace: () => ipcRenderer.invoke("harness:pick-workspace") as Promise<string | null>,
});
