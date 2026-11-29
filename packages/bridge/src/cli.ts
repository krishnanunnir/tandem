import { startHarnessServer, writeServerInfo } from "./index.js";

const portArg = process.argv.find((a) => a.startsWith("--port="));
const port = portArg ? Number(portArg.split("=")[1]) : 8787;

const running = await startHarnessServer({ port });
await writeServerInfo({ port: running.port, token: running.token });
console.log(`harness bridge listening on ws://127.0.0.1:${running.port}`);
console.log(`token: ${running.token}`);

const shutdown = async () => {
	await running.close();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
