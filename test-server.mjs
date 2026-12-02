import http from "node:http";

// What the node:test specs of server.mjs share (server.nodetest.mjs, server-routes.nodetest.mjs):
// a stand-in agent, a port-0 listen, and a client that reads redirects and upgrades as
// they are rather than following them.

export const SECRET = "x".repeat(40);
export const ALICE = "11111111-2222-3333-4444-555555555555";

// Stands in for the agent's server: echoes the URL it was handed (so the forced
// ?client= is visible), and accepts any WebSocket upgrade, echoing the URL too.
export const inner = http.createServer((req, res) => res.end(`agent:${req.url}`));
inner.on("upgrade", (req, socket) =>
  socket.end(
    "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n" +
      `x-url: ${req.url}\r\n\r\n`,
  ),
);

/** Listens on a free local port; resolves the server's base URL. */
export async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The cookies a response set, as a `cookie` request header. */
export const cookiesOf = (res) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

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
