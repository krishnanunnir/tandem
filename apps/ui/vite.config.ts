import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function readServerInfo(): { port: number; token: string } {
	const file = process.env.HARNESS_SERVER_INFO ?? path.join(os.homedir(), ".harness", "server.json");
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
		if (typeof parsed.port === "number" && typeof parsed.token === "string") {
			return { port: parsed.port, token: parsed.token };
		}
	} catch {
		// bridge not started yet; UI will surface a connection error
	}
	return { port: 8787, token: "" };
}

const info = readServerInfo();

export default defineConfig({
	plugins: [react()],
	server: {
		port: 5173,
	},
	define: {
		__HARNESS_WS_URL__: JSON.stringify(`ws://127.0.0.1:${info.port}`),
		__HARNESS_TOKEN__: JSON.stringify(info.token),
	},
});
