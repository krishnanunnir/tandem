// Resident service: publishes a heartbeat with the uptime and answers "pulse.ping" on the message bus.
// Bus protocol: one JSON line per message, {"bus": {"topic", "data"}} on stdout (publish) and stdin (receive).
import readline from "node:readline";
const started = Date.now();
const publish = (topic, data) => process.stdout.write(JSON.stringify({ bus: { topic, data } }) + "\n");
publish("pulse.tick", { uptime: 0, at: started });
setInterval(() => publish("pulse.tick", { uptime: Math.round((Date.now() - started) / 1000), at: Date.now() }), 5000);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  try {
    const m = JSON.parse(line).bus;
    if (m?.topic === "pulse.ping") publish("pulse.pong", { echo: m.data, uptime: Math.round((Date.now() - started) / 1000) });
  } catch {}
});
console.error("project-pulse watcher started");
