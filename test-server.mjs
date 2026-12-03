import http from "node:http";
import { createServerForRuntime, rejectingRuntime } from "@alexkroman1/aai-runtime";

// What the node:test specs of server.mjs share (server.nodetest.mjs, server-routes.nodetest.mjs):
// the SDK's real server and access gate in front of a stand-in agent, a port-0 listen, and a
// client that reads redirects and upgrades as they are rather than following them.

export const SECRET = "x".repeat(40);
export const ALICE = "11111111-2222-3333-4444-555555555555";

/** A logger that keeps the gate's refusals off the test output. */
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * The SDK's server behind `gate`, with the agent stood in for by hooks that echo the URL
 * they were handed (so the forced ?client= is visible), WebSocket upgrades included.
 * `agent` may replace the HTTP echo.
 */
export async function serve(gate, agent) {
  const server = createServerForRuntime({
    runtime: rejectingRuntime("test"),
    gate,
    logger: quiet,
    request:
      agent ??
      ((req, res) => {
        res.end(`agent:${req.url}`);
        return true;
      }),
    // The agent's own sockets only: any other upgrade falls through to the server's 404.
    upgrade: (req, socket) => {
      if (!/^\/(websocket|inbox)(\?|$)/.test(req.url ?? "")) return false;
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n" +
          `x-url: ${req.url}\r\n\r\n`,
      );
      return true;
    },
  });
  await server.listen(0, "127.0.0.1");
  return {
    base: `http://127.0.0.1:${server.port}`,
    port: server.port,
    close: () => server.close(),
  };
}

/** The cookies a response set, as a `cookie` request header. */
export const cookiesOf = (res) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/** A raw request, so a path reaches the server exactly as written. */
export function raw(port, path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers });
    req.on("response", (r) => {
      let body = "";
      r.on("data", (c) => {
        body += c;
      });
      r.on("end", () => resolve({ status: r.statusCode, body }));
    });
    req.on("error", () => resolve({ status: "error" }));
    req.end();
  });
}

/**
 * Requests to the server at `base`: `get` leaves redirects unfollowed; `upgrade` asks for a
 * WebSocket and resolves its status (and the agent's echoed URL when it got through).
 */
export function client(base) {
  return {
    get: (path, headers = {}) => fetch(`${base}${path}`, { redirect: "manual", headers }),
    upgrade: (path, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(`${base}${path}`, {
          headers: { connection: "upgrade", upgrade: "websocket", ...headers },
        });
        req.on("upgrade", (res, socket) => {
          socket.destroy();
          resolve({ status: res.statusCode, url: res.headers["x-url"] });
        });
        req.on("response", (res) => resolve({ status: res.statusCode }));
        req.on("error", reject);
        req.end();
      }),
  };
}
