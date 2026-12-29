import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "./index.js";

const manifest = {
  version: 1 as const,
  sourceRepo: "gyspnk/gyschordweb",
  sourceCommit: "a3d1ea7",
  generatedAt: "2026-08-14T00:00:00.000Z",
  entries: [],
};
it("catalog validators detect same-size edits beyond the first item", async () => {
  const initial = ["first", "last"].map((id) => ({
    id,
    kind: "announcement" as const,
    title: id,
    body: "AB",
    url: `https://tjc.org/id/${id}/`,
    source: "tjc.org",
    updatedAt: "2026-10-06T00:00:00Z",
  }));
  const before = createApp({
    allowedOrigins: [],
    chordManifest: manifest,
    content: initial,
  });
  const response = await before.request("/api/v1/content/catalog");
  const etag = response.headers.get("etag")!;
  const after = createApp({
    allowedOrigins: [],
    chordManifest: manifest,
    content: initial.map((item) =>
      item.id === "last" ? { ...item, body: "CD" } : item,
    ),
  });
  const updated = await after.request("/api/v1/content/catalog", {
    headers: { "if-none-match": etag },
  });
  expect(updated.status).toBe(200);
  expect(updated.headers.get("etag")).not.toBe(etag);
  const stable = await after.request("/api/v1/content/catalog", {
    headers: { "if-none-match": updated.headers.get("etag")! },
  });
  expect(stable.status).toBe(304);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("rejects an HTML image response, cancels its body, and uses the publisher mirror", async () => {
  const cancel = vi.fn();
  const html = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode("<html>Temporarily unavailable</html>"),
      );
    },
    cancel,
  });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(html, { headers: { "content-type": "text/html" } }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { "content-type": "image/png" },
      }),
    );
  vi.stubGlobal("fetch", fetcher);
  const app = createApp({
    allowedOrigins: [],
    chordManifest: manifest,
    content: [],
  });
  const response = await app.request(
    `/api/v1/content/image?url=${encodeURIComponent("https://tjc.org/id/wp-content/uploads/cover.png")}`,
  );
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    new Uint8Array([137, 80, 78, 71]),
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
});

it("public article requests paint stale content, refresh once through waitUntil, and keep a stable ETag", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-06T00:00:00Z"));
  const html =
    "<html><title>Artikel</title><article><p>Published article text.</p></article></html>";
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => new Response(html));
  vi.stubGlobal("fetch", fetch);
  const app = createApp({
    allowedOrigins: [],
    chordManifest: manifest,
    content: [],
  });
  const path = `/api/v1/content/article?url=${encodeURIComponent("https://tjc.org/id/test-article/")}`;
  const initial = await Promise.all([
    app.request(path),
    app.request(path),
    app.request(path),
  ]);
  expect(initial.every((response) => response.status === 200)).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
  const etag = initial[0]!.headers.get("etag")!;
  const first = await initial[0]!.json();
  vi.setSystemTime(new Date("2026-10-06T00:11:00Z"));
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  fetch.mockImplementation(async () => {
    await wait;
    return new Response(html);
  });
  const background: Promise<unknown>[] = [];
  const context = {
    waitUntil: (task: Promise<unknown>) => {
      background.push(task);
    },
    passThroughOnException: () => {},
    props: {},
  };
  const stale = await app.request(path, undefined, {}, context);
  expect(stale.status).toBe(200);
  expect(await stale.json()).toEqual(first);
  const conditional = await app.request(
    path,
    { headers: { "if-none-match": etag } },
    {},
    context,
  );
  expect(conditional.status).toBe(304);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(background.length).toBeGreaterThan(0);
  release();
  await Promise.all(background);
  const refreshed = await app.request(path, {
    headers: { "if-none-match": etag },
  });
  expect(refreshed.status).toBe(304);
  fetch.mockResolvedValue(new Response(html.replace("Published", "Refreshed")));
  vi.setSystemTime(new Date("2026-10-06T00:22:00Z"));
  await app.request(path, undefined, {}, context);
  await Promise.all(background);
  const changed = await app.request(path, {
    headers: { "if-none-match": etag },
  });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("etag")).not.toBe(etag);
  expect(JSON.stringify(await changed.json())).toContain("Refreshed");
});

it("sanitizes cached /content/image CORS headers and issues fresh request ids", async () => {
  const store = new Map<string, Response>();
  vi.stubGlobal("caches", {
    default: {
      match: async (request: Request) => store.get(request.url)?.clone(),
      put: async (request: Request, response: Response) => {
        store.set(request.url, response.clone());
      },
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response("img", {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    ),
  );
  const app = createApp({
    allowedOrigins: ["http://localhost:5173"],
    chordManifest: manifest,
    content: [],
  });
  const path = `/api/v1/content/image?url=${encodeURIComponent("https://tjc.org/id/wp-content/uploads/cover.png")}`;
  const first = await app.request(path, {
    headers: { Origin: "http://localhost:5173", "x-request-id": "req-1" },
  });
  const second = await app.request(path, {
    headers: { Origin: "http://localhost:5173", "x-request-id": "req-2" },
  });
  expect(first.headers.get("access-control-allow-origin")).toBe("*");
  expect(first.headers.get("access-control-allow-credentials")).toBeNull();
  expect(first.headers.get("vary")).toBeNull();
  expect(first.headers.get("x-request-id")).toBe("req-1");
  expect(second.headers.get("x-request-id")).toBe("req-2");
  expect(second.headers.get("x-gys-cache")).toBe("hit");
});

it("still verifies fork-pdf integrity when upstream ignores Range and returns 200", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response(new Uint8Array([37, 80, 68, 70, 45]), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        }),
    ),
  );
  const app = createApp({
    allowedOrigins: ["http://localhost:5173"],
    chordManifest: manifest,
    content: [],
  });
  const response = await app.request(
    "/api/v1/content/fork-pdf?commit=4f0d39b&path=assets%2Fdata%2Fpdf%2Fkr%2Fkr_master.pdf",
    { headers: { Origin: "http://localhost:5173", range: "bytes=0-4" } },
  );
  expect(response.status).toBe(502);
  expect(
    ((await response.json()) as { error: { code: string } }).error.code,
  ).toBe("INTEGRITY_ERROR");
});
