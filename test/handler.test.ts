import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleRequest } from "../src/handler";
import type { Env } from "../src/index";

const env: Env = {
  CLOUDFLARE_ACCOUNT_ID: "acct",
  CLOUDFLARE_API_KEY: "key",
};

// The Workers runtime provides `caches.default` and `ctx.waitUntil`; Node
// does not, so give the handler an in-memory stand-in for both.
function createEdgeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res);
    }),
  };
}

function createCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(pending) };
}

function mockUpstream(status: string) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        success: true,
        errors: [],
        result: {
          canonical_deployment: { latest_stage: { status } },
        },
      }),
      { status: 200 },
    ),
  );
}

describe("handleRequest", () => {
  let edgeCache: ReturnType<typeof createEdgeCache>;

  beforeEach(() => {
    vi.restoreAllMocks();
    edgeCache = createEdgeCache();
    vi.stubGlobal("caches", { default: edgeCache });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns 400 when projectName is missing", async () => {
    const { ctx } = createCtx();
    const res = await handleRequest(
      new Request("https://example.com/"),
      env,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("No project defined.");
  });

  it("returns a shield response when upstream succeeds", async () => {
    mockUpstream("success");
    const { ctx, settle } = createCtx();

    const res = await handleRequest(
      new Request(`https://example.com/?projectName=unique-${Date.now()}`),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = (await res.json()) as { message: string; isError: boolean };
    expect(body.message).toBe("success");
    expect(body.isError).toBe(false);

    await settle();
    expect(edgeCache.put).toHaveBeenCalledOnce();
  });

  it("serves a repeat request from the edge cache", async () => {
    const fetchSpy = mockUpstream("success");
    const url = `https://example.com/?projectName=cached-${Date.now()}`;

    const first = createCtx();
    await handleRequest(new Request(url), env, first.ctx);
    await first.settle();

    const second = createCtx();
    const res = await handleRequest(new Request(url), env, second.ctx);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(edgeCache.match).toHaveBeenCalledTimes(2);
  });
});
