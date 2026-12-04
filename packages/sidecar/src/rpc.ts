/**
 * stdio transport for the Electron main process: newline-delimited JSON.
 *
 *   → {"id": 1, "method": "prompt", "params": {...}}
 *   ← {"id": 1, "result": ...}          or {"id": 1, "error": {"code", "message"}}
 *   ← {"events": [ ...WireEvent ]}       (batched, at most one write per frame)
 *
 * stdout carries only protocol lines; diagnostics go to stderr.
 */

import readline from "node:readline";
import { dispatch } from "./api.ts";
import type { App } from "./app.ts";
import type { WireEvent } from "./host.ts";

export function pushWireEvent(queue: WireEvent[], ev: WireEvent) {
  if (ev.t === "delta" && queue.length) {
    const prev = queue[queue.length - 1];
    if (prev.t === "delta" && prev.p === ev.p && prev.id === ev.id && prev.i === ev.i && prev.k === ev.k && typeof prev.d === "string" && typeof ev.d === "string") {
      queue[queue.length - 1] = { ...prev, d: prev.d + ev.d };
      return;
    }
  }
  queue.push(ev);
}

export function serveStdio(app: App, input = process.stdin, output: { write(s: string): unknown } = process.stdout) {
  const write = (obj: unknown) => output.write(JSON.stringify(obj) + "\n");
  let queue: WireEvent[] = [];
  let timer: NodeJS.Timeout | null = null;
  const unsubscribe = app.subscribe((ev) => {
    pushWireEvent(queue, ev);
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        const batch = queue;
        queue = [];
        if (batch.length) write({ events: batch });
      }, ev.t === "delta" || ev.t === "tool_update" ? 16 : 0);
    }
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return write({ id: null, error: { code: "parse_error", message: "invalid JSON" } });
    }
    const id = msg?.id ?? null;
    try {
      const result = await dispatch(app, String(msg?.method ?? ""), msg?.params ?? {});
      write({ id, result: result ?? null });
    } catch (err: any) {
      write({ id, error: { code: err?.code ?? "error", message: String(err?.message ?? err) } });
    }
  });
  write({ ready: true, pid: process.pid });
  return {
    close: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      queue = [];
      unsubscribe();
      rl.close();
    },
    closed: new Promise<void>((resolve) => rl.on("close", () => resolve())),
  };
}
