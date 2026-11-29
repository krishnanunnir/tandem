import { SessionManager } from "@mariozechner/pi-coding-agent";
import type { SessionInfo } from "@harness/protocol";

export async function listAllSessions(): Promise<SessionInfo[]> {
	return SessionManager.listAll();
}

export async function listWorkspaceSessions(cwd: string): Promise<SessionInfo[]> {
	return SessionManager.list(cwd);
}
