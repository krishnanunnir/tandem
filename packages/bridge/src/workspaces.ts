import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

export interface RecentWorkspaces {
	recent: string[];
}

export function harnessDataDir(): string {
	return path.join(os.homedir(), ".harness");
}

export function serverInfoFile(): string {
	return path.join(harnessDataDir(), "server.json");
}

export async function loadRecentWorkspaces(): Promise<RecentWorkspaces> {
	try {
		const raw = await fs.readFile(path.join(harnessDataDir(), "workspaces.json"), "utf-8");
		const parsed = JSON.parse(raw) as RecentWorkspaces;
		if (Array.isArray(parsed.recent)) return parsed;
	} catch {
		// missing or corrupt file
	}
	return { recent: [] };
}

export async function rememberWorkspace(cwd: string): Promise<void> {
	const data = await loadRecentWorkspaces();
	const resolved = path.resolve(cwd);
	const recent = [resolved, ...data.recent.filter((w) => path.resolve(w) !== resolved)].slice(0, 20);
	await fs.mkdir(harnessDataDir(), { recursive: true });
	await fs.writeFile(path.join(harnessDataDir(), "workspaces.json"), JSON.stringify({ recent }, null, "\t"));
}

export async function readServerInfo(): Promise<{ port: number; token: string } | null> {
	try {
		const raw = await fs.readFile(serverInfoFile(), "utf-8");
		const parsed = JSON.parse(raw) as { port?: number; token?: string };
		if (typeof parsed.port === "number" && typeof parsed.token === "string") {
			return { port: parsed.port, token: parsed.token };
		}
	} catch {
		// no server info yet
	}
	return null;
}

export async function writeServerInfo(info: { port: number; token: string }): Promise<void> {
	await fs.mkdir(harnessDataDir(), { recursive: true });
	await fs.writeFile(serverInfoFile(), JSON.stringify(info, null, "\t"), { mode: 0o600 });
}
