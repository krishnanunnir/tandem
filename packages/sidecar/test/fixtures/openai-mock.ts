/**
 * A minimal OpenAI-compatible server (chat/completions with SSE streaming and
 * tool calls, plus /v1/models) for exercising pi's real HTTP provider path.
 * Turn 1 asks to read a file; turn 2 answers with what the tool returned.
 */

import http from "node:http";

export function startOpenAIMock() {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-gpt", object: "model" }] }));
      }
      if (!req.url?.endsWith("/chat/completions")) {
        res.writeHead(404);
        return res.end();
      }
      const json = JSON.parse(body || "{}");
      requests.push({ auth: req.headers.authorization, body: json });
      const msgs: any[] = json.messages ?? [];
      const toolResult = [...msgs].reverse().find((m) => m.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (delta: any, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (!toolResult) {
        send({ role: "assistant", content: "Let me read it." });
        send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: '"notes.txt"}' } }] });
        send({}, "tool_calls");
      } else {
        const text = String(typeof toolResult.content === "string" ? toolResult.content : JSON.stringify(toolResult.content));
        for (const piece of ["The file ", "says: ", text.trim().split("\n")[0]]) send({ content: piece });
        send({}, "stop");
      }
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: json.model, choices: [], usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  return new Promise<{ url: string; requests: any[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as any).port;
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
