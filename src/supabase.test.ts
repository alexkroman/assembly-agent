import { HttpError } from "@alexkroman1/aai/utils";
import { afterEach, expect, test, vi } from "vitest";
import { SUPABASE_ENV } from "../test/helpers/supabase.ts";
import { db, forUser, owned, run } from "./supabase.ts";

// supabase.ts: the query builder's fetch (refusals thrown as HttpError, the caller's
// signal passed on) and forUser, the one way into a per-user table.

afterEach(() => {
  vi.unstubAllGlobals();
});

const ctx = { env: SUPABASE_ENV };

/** Answer every request with `res`, recording each URL, init and decoded body. */
function answer(res: () => Response) {
  const seen: { url: string; init: RequestInit | undefined; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url: decodeURIComponent(url), init, body });
      return res();
    }),
  );
  return seen;
}

/** The HttpError `query` fails with; anything else fails the spec. */
const refusal = async (query: Promise<unknown>): Promise<HttpError> => {
  const err = await query.then(
    () => new Error("expected a refusal, got an answer"),
    (e: unknown) => e,
  );
  if (err instanceof HttpError) return err;
  throw err;
};

test("a refusal is thrown as an HttpError with PostgREST's own message", async () => {
  answer(
    () =>
      new Response(JSON.stringify({ message: "duplicate key", code: "23505" }), { status: 409 }),
  );
  const err = await refusal(run(db(ctx).from("settings").select("value")));
  expect(err.status).toBe(409);
  expect(err.message).toBe("Supabase 409: duplicate key");
  expect(err.body).toEqual({ message: "duplicate key", code: "23505" });
});

test("a refusal that isn't PostgREST's JSON reads as its text, or just its status", async () => {
  answer(() => new Response("upstream timeout", { status: 504 }));
  expect((await refusal(run(db(ctx).from("settings").select()))).message).toBe(
    "Supabase 504: upstream timeout",
  );
  answer(() => new Response("", { status: 500 }));
  const empty = await refusal(run(db(ctx).from("settings").select()));
  expect(empty.message).toBe("Supabase 500");
  expect(empty.body).toBeUndefined();
});

test("the caller's signal cancels the request; a query sends the service key", async () => {
  const seen = answer(() => new Response("[]"));
  const signal = new AbortController().signal;
  await run(
    db({ ...ctx, signal })
      .from("settings")
      .select(),
  );
  expect(seen[0]?.init?.signal).toBe(signal);
  expect(seen[0]?.init?.headers).toMatchObject({
    apikey: "sb-test",
    authorization: "Bearer sb-test",
  });
  await run(db(ctx).from("settings").select());
  expect(seen[1]?.init?.signal).toBeUndefined();
});

test("forUser filters every read, update and delete to the user", async () => {
  const seen = answer(() => new Response("[]"));
  const sam = forUser(owned(ctx, "u_sam"), "memory_files");
  await run(sam.select("path"));
  await run(sam.update({ content: "x" }).eq("path", "MEMORY.md"));
  await run(sam.delete().eq("path", "MEMORY.md"));
  for (const { url } of seen) expect(url).toContain("client_id=eq.u_sam");
  expect(seen.map((s) => s.init?.method)).toEqual(["GET", "PATCH", "DELETE"]);
  // The default columns are all of them.
  await run(sam.select());
  expect(seen[3]?.url).toContain("select=*");
});

test("forUser stamps the user on every row written, over any other it claims", async () => {
  const seen = answer(() => new Response(null, { status: 201 }));
  const sam = forUser(owned(ctx, "u_sam"), "profile");
  await run(sam.insert({ key: "name", value: "Sam", client_id: "u_eve" }));
  await run(
    sam.upsert(
      [
        { key: "name", value: "Sam" },
        { key: "email", value: "s@x.io" },
      ],
      {
        onConflict: "client_id,key",
      },
    ),
  );
  expect(seen[0]?.body).toEqual({ key: "name", value: "Sam", client_id: "u_sam" });
  expect(seen[1]?.body).toEqual([
    { key: "name", value: "Sam", client_id: "u_sam" },
    { key: "email", value: "s@x.io", client_id: "u_sam" },
  ]);
  expect(seen[1]?.url).toContain("on_conflict=client_id,key");
});
