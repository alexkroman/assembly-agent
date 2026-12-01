// The calling agent's server: the built agent, with only what Twilio needs exposed.
// Twilio streams an answered call to WS /phone (the call id rides as a <Parameter>, and
// sessionContext refuses any id that isn't an approved call). Everything else the aai
// server serves (its web page, routes, workflow API) is refused, so nobody can talk to
// this agent, or spend its keys, except through a call the assistant placed.

import http from "node:http";
import { createProjectServer } from "@alexkroman1/aai-cli/start";

const project = await createProjectServer({ cwd: import.meta.dirname });
const inner = project.node;

const OPEN_HTTP = new Set(["/health"]);
const pathOf = (raw) => {
  try {
    return new URL(raw ?? "/", "http://x").pathname;
  } catch {}
};

const server = http.createServer((req, res) => {
  if (OPEN_HTTP.has(pathOf(req.url) ?? "")) {
    inner.emit("request", req, res);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.on("upgrade", (req, socket, head) => {
  const path = pathOf(req.url);
  if (path === "/phone" || path?.startsWith("/phone/")) {
    inner.emit("upgrade", req, socket, head);
    return;
  }
  socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
});

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST?.trim() || "0.0.0.0";
server.listen(port, host, () => console.log(`caller on http://${host}:${port}`));

let stopping = false;
const stop = () => {
  if (stopping) process.exit(1);
  stopping = true;
  server.closeAllConnections();
  void Promise.race([
    Promise.all([project.close(), new Promise((r) => server.close(r))]),
    new Promise((r) => setTimeout(r, 3000).unref()),
  ]).finally(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
