import {
  type RouteContext,
  RouteError,
  type RouteHandler,
  type RouteRequest,
} from "@alexkroman1/aai";
import { isRecord } from "@alexkroman1/aai/utils";
import { routes } from "../../src/routes.ts";

// Calling one of routes.ts's /api handlers the way the server does: a parsed request,
// `?client=` already the signed-in user's id (server.mjs forces it).

/** The handler at `key` ("GET /profile"), or the spec fails loudly. */
export function routeAt(key: string): RouteHandler {
  const handler = routes[key];
  if (!handler) throw new Error(`no ${key} route`);
  return handler;
}

/** A request to `key` from `clientId` (none: not signed in). */
export function request(
  key: string,
  init: {
    clientId?: string;
    body?: unknown;
    query?: Record<string, string>;
    params?: Record<string, string>;
    headers?: Record<string, string>;
    rawBody?: string;
  } = {},
): RouteRequest {
  const [method = "GET", path = "/"] = key.split(" ");
  const req: RouteRequest = {
    method,
    path,
    params: init.params ?? {},
    query: { ...init.query, ...(init.clientId ? { client: init.clientId } : {}) },
    headers: init.headers ?? {},
    body: init.body,
  };
  if (init.clientId) req.clientId = init.clientId;
  if (init.rawBody !== undefined) req.rawBody = init.rawBody;
  return req;
}

/** Call the route at `key` as `init` says, with the route context `ctx`. */
export function callRoute(
  key: string,
  init: Parameters<typeof request>[1],
  ctx: RouteContext,
): ReturnType<RouteHandler> {
  return routeAt(key)(request(key, init), ctx);
}

/**
 * The refusal a route answered, from either door: a `routeResponse` returned (route()'s
 * body and ?client= checks, the webhook's signature) or a `routeError` thrown inside.
 * Fails the spec when the route answered normally.
 */
export async function refusal(answer: unknown): Promise<{ status: number; error: string }> {
  let out: unknown;
  try {
    out = await answer;
  } catch (err) {
    if (err instanceof RouteError) return { status: err.status, error: err.message };
    throw err;
  }
  if (isRecord(out) && typeof out.status === "number" && out.status >= 400) {
    const body = out.body;
    const error = isRecord(body) && typeof body.error === "string" ? body.error : "";
    return { status: out.status, error };
  }
  throw new Error(`not refused: ${JSON.stringify(out)}`);
}
