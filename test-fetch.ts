import {
  type FetchRouteHandler,
  type FetchRoutesOptions,
  type FetchRouteTable,
  type StubFetchRoutes,
  stubFetchRoutes,
} from "@alexkroman1/aai/testing";
import { afterEach } from "vitest";

// The SDK's stubFetchRoutes, restored after every test: the shape the specs were written
// against (an older SDK's `installFetchRoutes`).
const live: StubFetchRoutes[] = [];
afterEach(() => {
  while (live.length) live.pop()?.restore();
});

export function installFetchRoutes(
  routes: FetchRouteTable | readonly FetchRouteHandler[],
  options?: FetchRoutesOptions,
): StubFetchRoutes {
  const net = stubFetchRoutes(routes, options);
  live.push(net);
  return net;
}
