import { app, BrowserWindow, dialog, ipcMain } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startHarnessServer } from "@harness/bridge";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let serverInfo: { port: number; token: string } | null = null;

async function createWindow() {
	const running = await startHarnessServer({ port: 0 });
	serverInfo = { port: running.port, token: running.token };

	mainWindow = new BrowserWindow({
		width: 1280,
		height: 860,
		titleBarStyle: "hiddenInset",
		backgroundColor: "#1a1b1e",
		webPreferences: {
			preload: path.join(__dirname, "preload.js"),
			contextIsolation: true,
			nodeIntegration: false,
		},
	});

	mainWindow.on("closed", () => {
		mainWindow = null;
	});

	const uiIndex = path.join(__dirname, "../../ui/dist/index.html");
	await mainWindow.loadFile(uiIndex);
}

ipcMain.handle("harness:info", () => serverInfo);

ipcMain.handle("harness:pick-workspace", async () => {
	const result = await dialog.showOpenDialog(mainWindow!, {
		properties: ["openDirectory", "createDirectory"],
	});
	return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
});

app.whenReady().then(() => {
	createWindow();
	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
