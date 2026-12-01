// The calling agent's server: the built agent, with only what Twilio needs exposed.
// Twilio first POSTs /phone (the answered-call webhook, answered with TwiML), then streams
// the call to WS /phone (the call id rides as a <Parameter>, and sessionContext refuses
// any id that isn't an approved call). Everything else the aai
// server serves (its web page, routes, workflow API) is refused, so nobody can talk to
// this agent, or spend its keys, except through a call the assistant placed.

import { createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { createProjectServer } from "@alexkroman1/aai-cli/start";

const project = await createProjectServer({ cwd: import.meta.dirname });
const inner = project.node;

const OPEN_HTTP = new Set(["/health"]);
/** A path that hides a separator from one parser but not another: never forwarded. */
const ENCODED_SEPARATOR = /%2f|%5c|\\/i;

/**
 * The request's path and query as WE parse them, or undefined for one we won't forward.
 * The inner server is then handed exactly this, so the check and its router can't read
 * two different paths out of one request.
 */
function canonical(raw) {
  const rawPath = String(raw ?? "/").split("?", 1)[0];
  if (ENCODED_SEPARATOR.test(rawPath)) return;
  try {
    const url = new URL(raw ?? "/", "http://x");
    return { path: url.pathname, url: `${url.pathname}${url.search}` };
  } catch {}
}

/**
 * Twilio's X-Twilio-Signature on the stream's WebSocket handshake: HMAC-SHA1 of the full
 * URL Twilio connected to, under TWILIO_AUTH_TOKEN, base64.
 * TWILIO_STREAM_AUTH=enforce refuses a bad or missing one; until a real call has proven
 * Twilio signs these, the default only logs the result.
 */
function twilioSignatureOk(req) {
  const token = process.env.TWILIO_AUTH_TOKEN;
  const given = req.headers["x-twilio-signature"];
  if (!token || typeof given !== "string") return false;
  const base = (process.env.PUBLIC_URL ?? "").replace(/^http/, "ws").replace(/\/+$/, "");
  const want = createHmac("sha1", token).update(`${base}${req.url}`).digest("base64");
  const a = Buffer.from(want);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  const at = canonical(req.url);
  // Twilio's answered-call webhook: POST /phone?carrier=twilio, answered with TwiML that
  // streams the audio to WS /phone (the call's id rides its query as param.call).
  const phoneHook = at?.path === "/phone" && req.method === "POST";
  if (at && (OPEN_HTTP.has(at.path) || phoneHook)) {
    req.url = at.url;
    inner.emit("request", req, res);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

server.on("upgrade", (req, socket, head) => {
  const at = canonical(req.url);
  if (at && (at.path === "/phone" || at.path.startsWith("/phone/"))) {
    req.url = at.url;
    const signed = twilioSignatureOk(req);
    if (!signed && process.env.TWILIO_STREAM_AUTH === "enforce") {
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    console.log(`phone stream: twilio signature ${signed ? "valid" : "MISSING OR INVALID"}`);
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
