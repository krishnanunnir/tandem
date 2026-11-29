export interface HarnessBootstrap {
	wsUrl: string;
	token: string;
	pickWorkspace?: () => Promise<string | null>;
}

interface ElectronHarness {
	info: () => Promise<{ port: number; token: string } | null>;
	pickWorkspace?: () => Promise<string | null>;
}

export async function getBootstrap(): Promise<HarnessBootstrap> {
	const electron = (window as unknown as { harness?: ElectronHarness }).harness;
	if (electron?.info) {
		const info = await electron.info();
		if (info) {
			return {
				wsUrl: `ws://127.0.0.1:${info.port}`,
				token: info.token,
				pickWorkspace: electron.pickWorkspace,
			};
		}
	}
	return { wsUrl: __HARNESS_WS_URL__, token: __HARNESS_TOKEN__ };
}
