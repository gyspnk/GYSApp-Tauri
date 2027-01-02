import { Hono } from "hono";
import { ContentCache, contentEtag } from "./content-cache.js";
import { fetchOfficialPdf } from "./pdf-proxy.js";
import { fetchOfficialImage } from "./image-proxy.js";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  DISTRIBUTED_ASSET_CONFIG,
  ChordManifestV1Schema,
  ErrorResponseSchema,
  OnlineContentSchema,
  type ChordManifestV1,
  type ErrorCode,
  type OnlineContent,
  EdgeTtsRequestSchema,
  EdgeTtsVoicesResponseSchema,
  DistributedAssetTrackManifestSchema,
  SuaraSejatiFeedSchema,
} from "@gys/contracts";
import {
  isOfficialPdfUrl,
  literatureIssuePostUrl,
  extractOfficialPdfUrl,
} from "@gys/contracts/literature-source";
import * as z from "zod";
import { chordManifest as generatedChordManifest } from "./chord-manifest.js";
import { normalizeSauhPosts, onlyTodaySauh } from "./sauh.js";
import { fetchLiteratureCatalog } from "./literature.js";
import { fetchSuaraSejati } from "./suara.js";
import { fetchArticle, htmlToText } from "./article.js";
import { egysUpstreamCommit } from "./egys-provenance.js";
import { egysOpenApiContract } from "./egys-contract.js";
import { forkPdfSource } from "./fork-pdf-source.js";
import { normalizeEgysV1Profile } from "./egys-v1.js";
import { synthesizeAzureSpeech } from "./azure-speech.js";
import { synthesizeEdgeSpeech } from "./edge-relay.js";

const ContentKindSchema = z.enum([
  "literature",
  "media",
  "sauh",
  "announcement",
]);
const ReportSchema = z.object({
  category: z.string().min(1).max(80),
  message: z.string().min(1).max(2_000),
  url: z
    .string()
    .url()
    .refine((value) => ["http:", "https:"].includes(new URL(value).protocol))
    .optional(),
});
const ForkPdfQuerySchema = z.object({
  commit: z.string().regex(/^[a-f0-9]{7,64}$/i),
  path: z.string().min(1).max(512),
});
const DISTRIBUTED_MANIFESTS = Object.fromEntries(
  DISTRIBUTED_ASSET_CONFIG.definitions
    .filter((definition) => !definition.bundledByDefault)
    .map((definition) => [
      definition.code,
      DISTRIBUTED_ASSET_CONFIG.manifestUrls[definition.track],
    ]),
);
const DISTRIBUTED_HYMN_INDEXES = Object.fromEntries(
  DISTRIBUTED_ASSET_CONFIG.definitions.flatMap((definition) =>
    definition.kind === "hymnal" && definition.metadata
      ? [
          [
            definition.code,
            {
              url: definition.metadata.downloadUrl,
              sizeBytes: definition.metadata.sizeBytes,
            },
          ],
        ]
      : [],
  ),
) as Record<string, { url: string; sizeBytes: number }>;
const EGYS_V1_GOOGLE_CLIENT_ID =
  "748303683851-46ea0qkq8ti4r6lh8ss5aivf60ct71u7.apps.googleusercontent.com";
const IMMUTABLE_FETCH_CACHE = {
  cf: {
    cacheEverything: true,
    cacheTtlByStatus: { "200-299": 31536000, "400-599": 0 },
  },
};
const MUTABLE_MANIFEST_FETCH_CACHE = {
  cf: {
    cacheEverything: true,
    cacheTtlByStatus: { "200-299": 300, "400-599": 0 },
  },
};
const EgysGoogleLoginSchema = z.object({
  credential: z.string().trim().min(1).max(16_384),
});

function trustedDistributedPackageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname === "github.com" &&
      /^\/ThenGB\/GYSApp-Data\/releases\/download\/[^/]+\/[^/]+$/.test(
        url.pathname,
      )
    );
  } catch {
    return false;
  }
}

function limitStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  expectedBytes?: number,
): ReadableStream<Uint8Array> {
  let received = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          controller.error(
            new Error("Distributed asset exceeds manifest size"),
          );
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (expectedBytes !== undefined && received !== expectedBytes) {
          controller.error(
            new Error("Upstream stream truncated before expected size"),
          );
        }
      },
    }),
  );
}
export type BffConfig = {
  allowedOrigins: string[];
  chordManifest: ChordManifestV1;
  content: OnlineContent[];
  rateLimit?: { max: number; windowMs: number };
};

export type BffBindings = {
  ALLOWED_ORIGINS?: string;
  SAUH_SOURCE_URL?: string;
  SUARA_SOURCE_URL?: string;
  EGYS_API_BASE_URL?: string;
  EGYS_GOOGLE_CLIENT_ID?: string;
  EDGE_TTS_URL?: string;
  EDGE_TTS_VOICES_URL?: string;
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
  /** Set to "off" to stop the Worker synthesising Edge speech itself. */
  EDGE_RELAY?: string;
  LITERATURE_SOURCE_URL?: string;
  EGYS_UPSTREAM_COMMIT?: string;
};

/**
 * The voices the built-in relay is known to serve. Kept in step with the
 * defaults in apps/web/src/edge-speech.ts.
 */
const BUILT_IN_EDGE_VOICES = [
  {
    id: "id-ID-GadisNeural",
    name: "Gadis (Indonesia)",
    language: "id-ID",
    local: false,
  },
  {
    id: "id-ID-ArdiNeural",
    name: "Ardi (Indonesia)",
    language: "id-ID",
    local: false,
  },
  {
    id: "en-US-AriaNeural",
    name: "Aria (English)",
    language: "en-US",
    local: false,
  },
  {
    id: "zh-CN-XiaoxiaoNeural",
    name: "Xiaoxiao (Chinese · Female)",
    language: "zh-CN",
    local: false,
  },
] as const;

type BffVariables = {
  requestId: string;
};

const statusFor: Record<ErrorCode, ContentfulStatusCode> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 503,
  INTEGRITY_ERROR: 502,
  OFFLINE: 503,
  INTERNAL_ERROR: 500,
};

type AppContext = Context<{
  Bindings: BffBindings;
  Variables: BffVariables;
}>;

function requestId(c: AppContext): string {
  const existing = c.get("requestId");
  if (existing) return existing;
  const incoming = c.req.header("x-request-id");
  return incoming && /^[A-Za-z0-9._-]{1,64}$/.test(incoming)
    ? incoming
    : crypto.randomUUID();
}

class ProviderRejection extends Error {
  public constructor(
    public readonly status: number,
    public readonly detail: string,
  ) {
    super(`e-GYS rejected the login request (HTTP ${status})`);
  }
}

function errorResponse(c: AppContext, code: ErrorCode, message: string) {
  const id = requestId(c);
  c.header("x-request-id", id);
  const body = ErrorResponseSchema.parse({
    error: { code, message, requestId: id },
  });
  return c.json(body, statusFor[code]);
}

function safeText(value: string): string {
  return htmlToText(value).replace(/\s+/g, " ").trim();
}

const originSetCache = new Map<string, ReadonlySet<string>>();

function originSet(
  c: AppContext,
  fallbackSet: ReadonlySet<string>,
): ReadonlySet<string> {
  const raw = c.env?.ALLOWED_ORIGINS;
  if (!raw) return fallbackSet;
  const cached = originSetCache.get(raw);
  if (cached) return cached;
  const parsed = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const next = parsed.length ? new Set(parsed) : fallbackSet;
  if (originSetCache.size > 16) originSetCache.clear();
  originSetCache.set(raw, next);
  return next;
}

const WS_TEXT_DECODER = new TextDecoder();
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const HEADER_TIMEOUT_MS = 10_000;

async function fetchWithHeaderTimeout(
  input: string | URL,
  init: RequestInit & { cf?: unknown },
  clientSignal: AbortSignal,
  timeoutMs = HEADER_TIMEOUT_MS,
): Promise<Response> {
  if (clientSignal.aborted) {
    throw clientSignal.reason instanceof Error
      ? clientSignal.reason
      : new Error("Request aborted");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  clientSignal.addEventListener("abort", onAbort, { once: true });
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    clientSignal.removeEventListener("abort", onAbort);
  }
}

function egysBase(c: AppContext): string | undefined {
  const value = c.env?.EGYS_API_BASE_URL?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const localDevelopment =
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !localDevelopment) return undefined;
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function secureCookie(c: AppContext): boolean {
  return new URL(c.req.url).protocol === "https:";
}

function egysSessionCookieOptions(c: AppContext) {
  return {
    httpOnly: true,
    maxAge: 60 * 60 * 24 * 30,
    path: "/",
    sameSite: secureCookie(c) ? ("None" as const) : ("Lax" as const),
    secure: secureCookie(c),
    // Keep the BFF session available when browsers block unpartitioned
    // third-party cookies. The partition remains bound to the app's site.
    ...(secureCookie(c) ? { partitioned: true } : {}),
  };
}

function allowlistedTjcSource(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !["tjc.org", "www.tjc.org"].includes(url.hostname.toLowerCase())
    )
      return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function isSafeSessionToken(token: string): boolean {
  return (
    token.length > 0 && token.length <= 16_384 && !/[\s\x00-\x1f]/.test(token)
  );
}

const ALLOWED_UPSTREAM_COOKIES =
  /^(?!(?:egys_session|egys_wa_reference)=)(?:egys_[a-z0-9_-]+|phpsessid)=/i;
const UPSTREAM_JSON_MAX_BYTES = 512 * 1024;

function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    void response.body?.cancel();
    throw new Error("Upstream payload too large");
  }
  if (!response.body) return Promise.resolve("");
  return new Response(limitStream(response.body, maxBytes)).text();
}

async function readBoundedJson(
  response: Response,
  maxBytes = UPSTREAM_JSON_MAX_BYTES,
): Promise<unknown> {
  const text = await readBoundedText(response, maxBytes);
  return text ? JSON.parse(text) : {};
}

function egysHeaders(c: AppContext, headers?: HeadersInit): Headers {
  const next = new Headers(headers);
  next.set("accept", "application/json");
  const session = getCookie(c, "egys_session");
  const cookie = c.req
    .header("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .filter((part) => ALLOWED_UPSTREAM_COOKIES.test(part))
    .join("; ");
  const authorization = c.req.header("authorization")?.trim();
  if (cookie) next.set("cookie", cookie);
  if (
    authorization &&
    /^Bearer\s+[^\s\x00-\x1f]{1,16384}$/i.test(authorization)
  ) {
    next.set("authorization", authorization);
  } else if (session && isSafeSessionToken(session)) {
    next.set("authorization", `Bearer ${session}`);
  }
  next.set("x-request-id", requestId(c));
  return next;
}

async function requestEgysGoogleLogin(
  c: AppContext,
  credential: string,
): Promise<Response | undefined> {
  const base = egysBase(c);
  if (!base) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const abort = () => controller.abort();
  if (c.req.raw.signal.aborted) controller.abort();
  else c.req.raw.signal.addEventListener("abort", abort, { once: true });
  try {
    return await fetch(`${base}/auth/google/callbackgis`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "x-request-id": requestId(c),
      },
      body: new URLSearchParams({
        __mode: "popup",
        client_id:
          c.env?.EGYS_GOOGLE_CLIENT_ID?.trim() || EGYS_V1_GOOGLE_CLIENT_ID,
        credential,
        ismobile: "1",
        select_by: "btn",
      }),
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    c.req.raw.signal.removeEventListener("abort", abort);
  }
}

function egysGoogleRejectionMessage(payload: unknown): string {
  const message =
    typeof payload === "object" &&
    payload !== null &&
    "message" in payload &&
    typeof payload.message === "string"
      ? payload.message.toLowerCase()
      : "";
  if (
    message.includes("not registered") ||
    message.includes("not_registered") ||
    message.includes("no egys account") ||
    message.includes("no e-gys account")
  )
    return "Akun Google belum terdaftar di e-GYS";
  if (message.includes("token is not valid"))
    return "Token Google ditolak oleh e-GYS";
  return "Google login was rejected by e-GYS";
}

function forwardSetCookie(c: AppContext, upstream: Response): void {
  if (!upstream.ok) return;
  const headersWithGetSetCookie = upstream.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const values =
    typeof headersWithGetSetCookie.getSetCookie === "function"
      ? headersWithGetSetCookie.getSetCookie()
      : (() => {
          const single = upstream.headers.get("set-cookie");
          return single ? [single] : [];
        })();
  const suffix = secureCookie(c)
    ? "; Path=/; HttpOnly; SameSite=None; Secure; Partitioned"
    : "; Path=/; HttpOnly; SameSite=Lax";
  for (const value of values) {
    if (!ALLOWED_UPSTREAM_COOKIES.test(value.trim())) continue;
    const sanitized = value
      .replace(/;\s*Domain=[^;]*/gi, "")
      .replace(/;\s*Path=[^;]*/gi, "")
      .replace(/;\s*HttpOnly\b/gi, "")
      .replace(/;\s*Secure\b/gi, "")
      .replace(/;\s*SameSite=[^;]*/gi, "")
      .replace(/;\s*Partitioned\b/gi, "");
    c.header("set-cookie", `${sanitized}${suffix}`, { append: true });
  }
}

async function requestEgys(
  c: AppContext,
  path: string,
  init: RequestInit = {},
): Promise<Response | undefined> {
  const base = egysBase(c);
  if (!base) return undefined;
  const url = `${base}/api/v1/${path.replace(/^\//, "")}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const abort = () => controller.abort();
  if (c.req.raw.signal.aborted) controller.abort();
  else c.req.raw.signal.addEventListener("abort", abort, { once: true });
  try {
    return await fetch(url, {
      ...init,
      headers: egysHeaders(c, init.headers),
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    c.req.raw.signal.removeEventListener("abort", abort);
  }
}

async function proxyEgysJson(
  c: AppContext,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const upstream = await requestEgys(c, path, init);
  if (!upstream)
    return new Response(
      JSON.stringify({
        error: {
          code: "UPSTREAM_UNAVAILABLE",
          message: "e-GYS is not configured for this deployment",
          requestId: requestId(c),
        },
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  const text = await readBoundedText(upstream, UPSTREAM_JSON_MAX_BYTES);
  if (!upstream.ok) {
    return new Response(text || "{}", {
      status: upstream.status,
      headers: { "content-type": "application/json" },
    });
  }
  let normalized = "{}";
  if (text) {
    try {
      normalized = JSON.stringify(JSON.parse(text));
    } catch {
      return new Response(
        JSON.stringify({
          error: {
            code: "INTEGRITY_ERROR",
            message: "e-GYS returned invalid JSON",
            requestId: requestId(c),
          },
        }),
        { status: 502, headers: { "content-type": "application/json" } },
      );
    }
  }
  forwardSetCookie(c, upstream);
  return new Response(normalized, {
    status: upstream.status,
    headers: { "content-type": "application/json" },
  });
}

export function createApp(
  config: BffConfig,
): Hono<{ Bindings: BffBindings; Variables: BffVariables }> {
  const manifest = ChordManifestV1Schema.parse(config.chordManifest);
  const content = config.content.map((item) =>
    OnlineContentSchema.parse({
      ...item,
      title: safeText(item.title),
      body: safeText(item.body),
    }),
  );
  const app = new Hono<{
    Bindings: BffBindings;
    Variables: BffVariables;
  }>();
  const defaultOrigins = new Set(config.allowedOrigins);
  const rateLimit = config.rateLimit ?? { max: 120, windowMs: 60_000 };
  const buckets = new Map<string, { startedAt: number; count: number }>();
  let lastBucketSweep = 0;
  let catalogEtagPromise: Promise<string> | undefined;
  const getCatalogEtag = () => (catalogEtagPromise ??= contentEtag(content));
  const literatureCache = new ContentCache<{
    catalog: Awaited<ReturnType<typeof fetchLiteratureCatalog>>;
    etag: string;
  }>(5 * 60_000);
  const suaraCache = new ContentCache<{
    items: Awaited<ReturnType<typeof fetchSuaraSejati>>;
    etag: string;
    generatedAt: string;
  }>(5 * 60_000);
  const articleCache = new ContentCache<{
    article: Awaited<ReturnType<typeof fetchArticle>>;
    etag: string;
  }>(10 * 60_000);
  const sauhCache = new ContentCache<{
    items: ReturnType<typeof normalizeSauhPosts>;
    etag: string;
  }>(60_000, 5 * 60_000);
  const issuePdfCache = new ContentCache<string>(
    24 * 60 * 60_000,
    60 * 60_000,
    256,
  );
  let inFlightForkPdf:
    | Promise<{
        status: number;
        body: ArrayBuffer;
        headers: [string, string][];
      }>
    | undefined;
  const inFlightImages = new Map<
    string,
    Promise<{ bytes: ArrayBuffer; contentType: string } | undefined>
  >();
  const deferContent = (c: AppContext) => (task: Promise<unknown>) => {
    try {
      c.executionCtx.waitUntil(task);
    } catch {
      /* Node/preview has no Worker execution context. */
    }
  };

  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    const allowedOrigins = originSet(c, defaultOrigins);
    const id = requestId(c);
    c.set("requestId", id);
    c.header("x-request-id", id);
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "strict-origin-when-cross-origin");
    c.header("x-frame-options", "DENY");
    c.header(
      "strict-transport-security",
      "max-age=31536000; includeSubDomains",
    );
    c.header("cross-origin-resource-policy", "same-site");
    c.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
    c.header(
      "content-security-policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (origin && !allowedOrigins.has(origin))
      return errorResponse(c, "FORBIDDEN", "Origin is not allowed");
    if (origin) {
      c.header("access-control-allow-origin", origin);
      c.header("access-control-allow-credentials", "true");
      c.header("vary", "Origin");
    }
    // Cookie-authenticated state changes must carry a browser origin (or an
    // explicit same-site fetch signal). A cross-site HTML form can attach the
    // HttpOnly e-GYS cookie but cannot forge these headers, so this closes the
    // CSRF gap without exposing a token to JavaScript. Native adapters may
    // identify themselves explicitly because they do not have Fetch Metadata.
    const stateChanging = ["POST", "PUT", "PATCH", "DELETE"].includes(
      c.req.method.toUpperCase(),
    );
    const hasCookie = Boolean(c.req.header("cookie"));
    const fetchSite = c.req.header("sec-fetch-site")?.toLowerCase();
    const nativeClient = c.req.header("x-gys-client") === "native";
    const sameSiteFetch =
      fetchSite === "same-origin" || fetchSite === "same-site";
    if (
      stateChanging &&
      hasCookie &&
      !origin &&
      !sameSiteFetch &&
      !nativeClient
    )
      return errorResponse(
        c,
        "FORBIDDEN",
        "Cookie-authenticated state changes require a trusted origin",
      );
    if (c.req.method.toUpperCase() === "OPTIONS") {
      await next();
      return;
    }
    const client =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      "anonymous";
    // PDF.js uses multiple byte requests per page; do not consume account quotas.
    // Only finite, <=8 MiB ranges for validated public PDFs get this budget.
    const range = /^bytes=(\d+)-(\d+)$/.exec(c.req.header("range") ?? "");
    const rangeStart = Number(range?.[1]);
    const rangeEnd = Number(range?.[2]);
    const pdfUrlQuery =
      c.req.method === "GET" && c.req.path === "/api/v1/content/pdf"
        ? (c.req.query("url") ?? "")
        : "";
    const pdfRange =
      pdfUrlQuery.length > 0 &&
      pdfUrlQuery.length <= 2_048 &&
      isOfficialPdfUrl(pdfUrlQuery) &&
      Number.isSafeInteger(rangeStart) &&
      Number.isSafeInteger(rangeEnd) &&
      rangeEnd >= rangeStart &&
      rangeEnd - rangeStart < 8 * 1024 * 1024;
    const key = `${pdfRange ? "pdf" : "api"}:${client}`;
    const maxRequests = rateLimit.max * (pdfRange ? 4 : 1);
    const now = Date.now();
    if (now - lastBucketSweep > rateLimit.windowMs || buckets.size > 2_000) {
      for (const [bucketKey, value] of buckets) {
        if (now - value.startedAt >= rateLimit.windowMs)
          buckets.delete(bucketKey);
      }
      if (buckets.size > 2_000) {
        let excess = buckets.size - 2_000;
        for (const bucketKey of buckets.keys()) {
          buckets.delete(bucketKey);
          if ((excess -= 1) <= 0) break;
        }
      }
      lastBucketSweep = now;
    }
    const current = buckets.get(key);
    const bucket =
      !current || now - current.startedAt >= rateLimit.windowMs
        ? { startedAt: now, count: 0 }
        : current;
    bucket.count += 1;
    buckets.set(key, bucket);
    if (bucket.count > maxRequests) {
      c.header(
        "retry-after",
        String(Math.ceil((bucket.startedAt + rateLimit.windowMs - now) / 1000)),
      );
      return errorResponse(c, "RATE_LIMITED", "Too many requests");
    }
    await next();
  });

  app.options("*", (c) => {
    const origin = c.req.header("origin");
    if (origin && !originSet(c, defaultOrigins).has(origin))
      return errorResponse(c, "FORBIDDEN", "Origin is not allowed");
    if (origin) {
      c.header("access-control-allow-origin", origin);
      c.header("access-control-allow-credentials", "true");
      c.header("vary", "Origin");
    }
    c.header("access-control-allow-methods", "GET,POST,OPTIONS");
    c.header(
      "access-control-allow-headers",
      "content-type,authorization,x-request-id,range,x-gys-client",
    );
    c.header("access-control-max-age", "600");
    return c.body(null, 204);
  });

  app.get("/api/v1/content/catalog", async (c) => {
    const etag = await getCatalogEtag();
    c.header("etag", etag);
    c.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json({ items: content });
  });

  app.get("/api/v1/assets/distributed/:code", async (c) => {
    const code = c.req.param("code");
    const manifestUrl = DISTRIBUTED_MANIFESTS[code];
    if (!manifestUrl)
      return errorResponse(c, "NOT_FOUND", "Distributed asset is unknown");
    try {
      const manifestResponse = await fetchWithHeaderTimeout(
        manifestUrl,
        { headers: { accept: "application/json" } },
        c.req.raw.signal,
      );
      if (!manifestResponse.ok) {
        await manifestResponse.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Distributed asset manifest is unavailable",
        );
      }
      const manifest = DistributedAssetTrackManifestSchema.parse(
        await readBoundedJson(manifestResponse, 2 * 1024 * 1024),
      );
      const item = manifest.packages.find(
        (candidate) => candidate.code === code,
      );
      if (!item || !trustedDistributedPackageUrl(item.downloadUrl))
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Distributed asset manifest is invalid",
        );
      const upstream = await fetchWithHeaderTimeout(
        item.downloadUrl,
        { headers: { accept: "application/octet-stream" } },
        c.req.raw.signal,
      );
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Distributed asset is unavailable",
        );
      }
      const contentLength = upstream.headers.get("content-length");
      if (contentLength && Number(contentLength) !== item.sizeBytes) {
        await upstream.body.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Distributed asset size is invalid",
        );
      }
      c.header("content-type", "application/octet-stream");
      c.header("content-length", String(item.sizeBytes));
      c.header("cache-control", "private, no-store");
      const safeFileName = item.fileName.replace(/["\r\n\\]/g, "_");
      c.header("content-disposition", `attachment; filename="${safeFileName}"`);
      return new Response(
        limitStream(upstream.body, item.sizeBytes, item.sizeBytes),
        {
          status: 200,
          headers: c.res.headers,
        },
      );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Distributed asset is unavailable",
      );
    }
  });

  app.get("/api/v1/assets/distributed/:code/index", async (c) => {
    const code = c.req.param("code");
    const index = DISTRIBUTED_HYMN_INDEXES[code];
    if (!index)
      return errorResponse(c, "NOT_FOUND", "Distributed hymn index is unknown");
    try {
      const upstream = await fetch(index.url, {
        ...IMMUTABLE_FETCH_CACHE,
        headers: { accept: "application/json" },
        signal: c.req.raw.signal,
      });
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Distributed hymn index is unavailable",
        );
      }
      const contentLength = upstream.headers.get("content-length");
      if (contentLength && Number(contentLength) !== index.sizeBytes) {
        await upstream.body.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Distributed hymn index size is invalid",
        );
      }
      c.header("content-type", "application/json; charset=utf-8");
      c.header("content-length", String(index.sizeBytes));
      c.header("cache-control", "public, max-age=31536000, immutable");
      return new Response(
        limitStream(upstream.body, index.sizeBytes, index.sizeBytes),
        {
          status: 200,
          headers: c.res.headers,
        },
      );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Distributed hymn index is unavailable",
      );
    }
  });

  app.get("/api/v1/content/literature", async (c) => {
    try {
      const source = allowlistedTjcSource(c.env?.LITERATURE_SOURCE_URL);
      const { catalog, etag } = await literatureCache.get(
        source ?? "default",
        async () => {
          const catalog = await fetchLiteratureCatalog(source);
          return { catalog, etag: await contentEtag(catalog.items) };
        },
        deferContent(c),
      );
      c.header("etag", etag);
      c.header(
        "cache-control",
        "public, max-age=300, stale-while-revalidate=3600",
      );
      if (c.req.header("if-none-match") === etag) return c.body(null, 304);
      return c.json(catalog);
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Literature source is unavailable",
      );
    }
  });

  app.get("/api/v1/content/sauh", async (c) => {
    let items: unknown[] = content.filter((item) => item.kind === "sauh");
    let etag: string | undefined;
    const sourceUrl = allowlistedTjcSource(c.env?.SAUH_SOURCE_URL);
    if (sourceUrl) {
      try {
        const day = new Date().toLocaleDateString("en-CA", {
          timeZone: "Asia/Jakarta",
        });
        const cached = await sauhCache.get(
          `${sourceUrl}:${day}`,
          async () => {
            const url = new URL(sourceUrl);
            url.searchParams.set("categories", "229");
            url.searchParams.set("per_page", "6");
            url.searchParams.set("orderby", "date");
            url.searchParams.set("order", "desc");
            url.searchParams.set("_embed", "wp:featuredmedia");
            const upstream = await fetch(url, {
              headers: { accept: "application/json" },
              redirect: "manual",
              signal: AbortSignal.timeout(8000),
            });
            if (!upstream.ok) {
              await upstream.body?.cancel();
              throw new Error("Sauh source unavailable");
            }
            const nextItems = onlyTodaySauh(
              normalizeSauhPosts(
                await readBoundedJson(upstream, 2 * 1024 * 1024),
              ),
            );
            return { items: nextItems, etag: await contentEtag(nextItems) };
          },
          deferContent(c),
        );
        items = cached.items;
        etag = cached.etag;
      } catch (error) {
        console.warn(
          "Sauh upstream unavailable; using packaged fallback",
          error,
        );
      }
    }
    items = onlyTodaySauh(
      items.filter((item): item is import("@gys/contracts").SauhPost =>
        Boolean(item && typeof item === "object" && "updatedAt" in item),
      ),
    );
    etag ??= await contentEtag(items);
    c.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
    c.header("etag", etag);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json({ items });
  });

  app.get("/api/v1/content/pdf-source", async (c) => {
    const source = c.req.query("url");
    const endpoint =
      source && source.length <= 2048
        ? literatureIssuePostUrl(source)
        : undefined;
    if (!source || !endpoint)
      return errorResponse(c, "FORBIDDEN", "Issue source is not allowlisted");
    let canonicalKey = source;
    try {
      const parsed = new URL(source);
      parsed.search = "";
      parsed.hash = "";
      canonicalKey = parsed.toString();
    } catch {
      return errorResponse(c, "FORBIDDEN", "Issue source is not allowlisted");
    }
    try {
      const url = await issuePdfCache.get(
        canonicalKey,
        async () => {
          const response = await fetch(endpoint, {
            headers: { accept: "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error("Issue metadata unavailable");
          }
          const resolved = extractOfficialPdfUrl(
            await readBoundedJson(response, 2 * 1024 * 1024),
            canonicalKey,
          );
          if (!resolved) throw new Error("Issue PDF unavailable");
          return resolved;
        },
        deferContent(c),
      );
      c.header(
        "cache-control",
        "public, max-age=3600, stale-while-revalidate=86400",
      );
      return c.json({ url });
    } catch {
      return errorResponse(c, "UPSTREAM_UNAVAILABLE", "Issue PDF unavailable");
    }
  });

  app.get("/api/v1/content/pdf", async (c) => {
    c.header("cross-origin-resource-policy", "cross-origin");
    c.header(
      "access-control-expose-headers",
      "Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified",
    );
    const rawUrl = c.req.query("url");
    if (!rawUrl || rawUrl.length > 2_048)
      return errorResponse(c, "VALIDATION_ERROR", "PDF url is required");
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return errorResponse(c, "VALIDATION_ERROR", "PDF url is invalid");
    }
    if (!isOfficialPdfUrl(url.href))
      return errorResponse(c, "FORBIDDEN", "PDF source is not allowlisted");
    try {
      const upstream = await fetchOfficialPdf(
        url,
        c.req.header("range"),
        c.req.raw.signal,
      );
      if (upstream) {
        c.header("content-type", "application/pdf");
        c.header(
          "cache-control",
          "public, max-age=86400, stale-while-revalidate=604800",
        );
        c.header("vary", "Range", { append: true });
        for (const header of [
          "content-length",
          "content-range",
          "accept-ranges",
          "etag",
          "last-modified",
        ]) {
          const value = upstream.headers.get(header);
          if (value) c.header(header, value);
        }
        return new Response(upstream.body, {
          status: upstream.status,
          headers: c.res.headers,
        });
      }
      return errorResponse(c, "UPSTREAM_UNAVAILABLE", "PDF source unavailable");
    } catch {
      return errorResponse(c, "UPSTREAM_UNAVAILABLE", "PDF source unavailable");
    }
  });

  /**
   * Same-origin image proxy for upstream TJC / S3 featured images.
   * Handles CORS, referrer requirements, fallback resizing and format negotiation.
   */
  app.get("/api/v1/content/image", async (c) => {
    c.header("cross-origin-resource-policy", "cross-origin");
    const rawUrl = c.req.query("url");
    if (!rawUrl || rawUrl.length > 2_048)
      return errorResponse(c, "VALIDATION_ERROR", "Image url is required");
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return errorResponse(c, "VALIDATION_ERROR", "Image url is invalid");
    }
    const hostname = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !["tjc.org", "www.tjc.org", "tjcorguploads.s3.amazonaws.com"].includes(
        hostname,
      )
    )
      return errorResponse(c, "FORBIDDEN", "Image source is not allowlisted");

    // Cache API, not just headers: a Worker response on workers.dev is not
    // stored by the CDN, so every hero image used to hit the origin again.
    const edge =
      typeof caches === "undefined"
        ? undefined
        : ((caches as unknown as { default?: Cache }).default ?? undefined);
    const reqUrl = new URL(c.req.url);
    const canonicalCacheUrl = new URL(reqUrl.pathname, reqUrl.origin);
    canonicalCacheUrl.searchParams.set("url", url.toString());
    const cacheKey = new Request(canonicalCacheUrl.toString(), {
      method: "GET",
    });
    let cached: Response | undefined;
    if (edge) {
      try {
        cached = await edge.match(cacheKey);
      } catch {
        cached = undefined;
      }
    }
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("x-gys-cache", "hit");
      headers.set("x-request-id", requestId(c));
      headers.set("x-content-type-options", "nosniff");
      headers.set("cross-origin-resource-policy", "cross-origin");
      headers.set("x-frame-options", "DENY");
      headers.set("referrer-policy", "strict-origin-when-cross-origin");
      headers.set(
        "strict-transport-security",
        "max-age=31536000; includeSubDomains",
      );
      headers.set(
        "permissions-policy",
        "camera=(), microphone=(), geolocation=()",
      );
      headers.set(
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
      return new Response(cached.body, { status: cached.status, headers });
    }

    const loadImage = async (): Promise<
      { bytes: ArrayBuffer; contentType: string } | undefined
    > => {
      let upstream = await fetchOfficialImage(url, AbortSignal.timeout(15_000));
      // WordPress metadata can advertise a resized variant whose file was
      // never copied to the mirror (e.g. `…-300x220.jpg` → 404). Serve the
      // original instead of letting every visit flash a broken thumbnail.
      const unsized = new URL(url.toString());
      unsized.pathname = unsized.pathname.replace(/-\d+x\d+(?=\.[^./]+$)/i, "");
      if (!upstream && unsized.pathname !== url.pathname) {
        upstream = await fetchOfficialImage(
          unsized,
          AbortSignal.timeout(15_000),
        );
      }
      if (!upstream || !upstream.body) {
        await upstream?.body?.cancel();
        return undefined;
      }
      const declaredLength = Number(upstream.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > IMAGE_MAX_BYTES) {
        await upstream.body.cancel();
        return undefined;
      }
      const bounded = limitStream(upstream.body, IMAGE_MAX_BYTES);
      const bytes = await new Response(bounded).arrayBuffer();
      if (!bytes.byteLength) return undefined;
      return {
        bytes,
        contentType: upstream.headers.get("content-type") || "image/jpeg",
      };
    };

    try {
      const flightKey = canonicalCacheUrl.toString();
      let shared = inFlightImages.get(flightKey);
      if (!shared) {
        const task = loadImage().finally(() => {
          if (inFlightImages.get(flightKey) === task)
            inFlightImages.delete(flightKey);
        });
        if (inFlightImages.size < 16) inFlightImages.set(flightKey, task);
        shared = task;
      }
      const result = await shared;
      if (result) {
        const cacheableHeaders = new Headers({
          "content-type": result.contentType,
          "content-length": String(result.bytes.byteLength),
          "cache-control":
            "public, max-age=604800, stale-while-revalidate=2592000",
          "access-control-allow-origin": "*",
          "cross-origin-resource-policy": "cross-origin",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "permissions-policy": "camera=(), microphone=(), geolocation=()",
          "content-security-policy":
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        });
        if (edge) {
          const stored = edge
            .put(
              cacheKey,
              new Response(new Uint8Array(result.bytes), {
                status: 200,
                headers: cacheableHeaders,
              }),
            )
            .catch(() => undefined);
          try {
            c.executionCtx.waitUntil(stored);
          } catch {
            // No execution context (tests, preview): finish the write anyway.
            await stored;
          }
        }
        const responseHeaders = new Headers(cacheableHeaders);
        responseHeaders.set("x-gys-cache", "miss");
        responseHeaders.set("x-request-id", requestId(c));
        return new Response(new Uint8Array(result.bytes), {
          status: 200,
          headers: responseHeaders,
        });
      }
    } catch {
      // Reader cancellation or oversized upstream image must not fail loudly.
    }

    return errorResponse(c, "UPSTREAM_UNAVAILABLE", "Image source unavailable");
  });

  /**
   * Internal article reader source. The URL is constrained to the official
   * TJC origin, fetched once into a short-lived Worker cache, and normalized to
   * plain text before it ever reaches the browser. The UI keeps the source
   * link as an explicit secondary action, but never redirects the reader.
   */
  app.get("/api/v1/content/article", async (c) => {
    const rawUrl = c.req.query("url");
    if (!rawUrl || rawUrl.length > 2_048)
      return errorResponse(c, "VALIDATION_ERROR", "Article url is required");
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return errorResponse(c, "VALIDATION_ERROR", "Article url is invalid");
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !["tjc.org", "www.tjc.org"].includes(url.hostname.toLowerCase()) ||
      /\.pdf$/i.test(url.pathname)
    )
      return errorResponse(c, "FORBIDDEN", "Article source is not allowlisted");
    url.search = "";
    url.hash = "";
    const key = url.toString();
    let entry: Awaited<ReturnType<typeof articleCache.get>>;
    try {
      entry = await articleCache.get(
        key,
        async () => {
          // One shared upstream request survives an individual reader disconnect.
          const article = await fetchArticle(key);
          const { fetchedAt: _fetchedAt, ...payload } = article;
          return { article, etag: await contentEtag(payload) };
        },
        deferContent(c),
      );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Article source is unavailable",
      );
    }
    const { etag } = entry;
    c.header("etag", etag);
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=3600",
    );
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json(entry.article);
  });

  /**
   * Same-origin copy of the chord manifest. The device network we target
   * blocks raw.githubusercontent.com, and the manifest is a stable, pinned
   * document, so the Worker serves it from one fixed upstream instead of the
   * browser reaching GitHub directly.
   */
  /**
   * Same-origin copy of the GYSApp-Fork hymnal release manifest. Devices whose
   * network blocks raw.githubusercontent.com could otherwise never resolve the
   * package, even though the master PDF itself is proxied.
   */
  app.get("/api/v1/content/fork-manifest", async (c) => {
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=3600",
    );
    try {
      const upstream = await fetchWithHeaderTimeout(
        "https://raw.githubusercontent.com/ThenGB/GYSApp-Data/main/latest/hymnals-manifest.json",
        { ...MUTABLE_MANIFEST_FETCH_CACHE },
        c.req.raw.signal,
      );
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Fork hymnal manifest unavailable",
        );
      }
      const text = await readBoundedText(upstream, 2 * 1024 * 1024);
      let normalized: string;
      try {
        normalized = JSON.stringify(JSON.parse(text));
      } catch {
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Fork hymnal manifest is invalid",
        );
      }
      return c.body(normalized, 200, {
        "content-type": "application/json",
      });
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Fork hymnal manifest unavailable",
      );
    }
  });

  app.get("/api/v1/content/chord-manifest", async (c) => {
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=3600",
    );
    try {
      const upstream = await fetchWithHeaderTimeout(
        "https://raw.githubusercontent.com/gyspnk/gyschordweb/main/docs/assets-chord-manifest.json",
        { ...MUTABLE_MANIFEST_FETCH_CACHE },
        c.req.raw.signal,
      );
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Chord manifest unavailable",
        );
      }
      const text = await readBoundedText(upstream, 2 * 1024 * 1024);
      let normalized: string;
      try {
        normalized = JSON.stringify(JSON.parse(text));
      } catch {
        return errorResponse(c, "INTEGRITY_ERROR", "Chord manifest is invalid");
      }
      return c.body(normalized, 200, { "content-type": "application/json" });
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Chord manifest unavailable",
      );
    }
  });

  /**
   * Same-origin binary proxy for canonical GYSChordWeb assets. Keeping the
   * source commit and path constrained by the generated lock prevents the
   * Worker from becoming an open proxy while making MIDI/chord/PDF fetches
   * reliable on browsers that reject cross-origin range requests.
   */
  app.get("/api/v1/content/music", async (c) => {
    const path = c.req.query("path");
    const commit = c.req.query("commit") ?? manifest.sourceCommit;
    if (!path || path.length > 512)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "Music asset path is required",
      );
    // The browser pins its own immutable commit in the generated lock. The
    // deployed Worker can lag that lock by one deploy, so accept any
    // well-formed commit id instead of rejecting a still-valid pin.
    if (!/^[0-9a-f]{7,40}$/i.test(commit))
      return errorResponse(
        c,
        "FORBIDDEN",
        "Music source commit is not allowlisted",
      );
    const allowlistedPath =
      /^assets\/(?:midi|soundfont|pdf|chord)\/[^/]+\.(?:mid|midi|sf2|pdf|json)$/i.test(
        path,
      ) && !path.includes("..");
    if (!allowlistedPath)
      return errorResponse(c, "FORBIDDEN", "Music asset is not allowlisted");
    const encodedPath = path
      .replace(/^docs\//, "")
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const url = `https://raw.githubusercontent.com/gyspnk/gyschordweb/${encodeURIComponent(commit)}/docs/${encodedPath}`;
    try {
      const range = c.req.header("range");
      const upstream = await fetchWithHeaderTimeout(
        url,
        {
          headers: {
            accept:
              "application/octet-stream,application/json,application/pdf,*/*",
            ...(range ? { range } : {}),
          },
          ...IMMUTABLE_FETCH_CACHE,
        },
        c.req.raw.signal,
      );
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Music asset unavailable",
        );
      }
      const isPdf = /\.pdf$/i.test(path);
      const isChord = /\.json$/i.test(path);
      c.header(
        "content-type",
        isPdf
          ? "application/pdf"
          : isChord
            ? "application/json"
            : "application/octet-stream",
      );
      c.header("cache-control", "public, max-age=31536000, immutable");
      c.header("cross-origin-resource-policy", "cross-origin");
      c.header(
        "access-control-expose-headers",
        "Accept-Ranges, Content-Length, Content-Range, ETag",
      );
      c.header("vary", "Range", { append: true });
      for (const header of [
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
      ]) {
        const value = upstream.headers.get(header);
        if (value) c.header(header, value);
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: c.res.headers,
      });
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Music asset unavailable",
      );
    }
  });

  /**
   * Same-origin proxy for the GYSApp-Fork KR master PDF. The browser-side
   * reader uses the immutable fork manifest for page offsets; this route only
   * serves that one allowlisted blob so a configured Worker can avoid raw
   * GitHub CORS/range variability without becoming an open proxy.
   */
  app.get("/api/v1/content/fork-pdf", async (c) => {
    const parsedQuery = ForkPdfQuerySchema.safeParse({
      commit: c.req.query("commit"),
      path: c.req.query("path"),
    });
    if (!parsedQuery.success)
      return errorResponse(c, "VALIDATION_ERROR", "Fork PDF query is invalid");
    const { commit, path } = parsedQuery.data;
    if (
      commit !== forkPdfSource.sourceCommit ||
      path !== forkPdfSource.masterPath
    )
      return errorResponse(
        c,
        "FORBIDDEN",
        "Fork PDF source is not allowlisted",
      );
    const encodedPath = forkPdfSource.masterPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const encodedRepo = forkPdfSource.sourceRepo
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const url = `https://raw.githubusercontent.com/${encodedRepo}/${encodeURIComponent(forkPdfSource.sourceCommit)}/${encodedPath}`;
    try {
      const range = c.req.header("range");
      if (!range) {
        if (!inFlightForkPdf) {
          const flight = (async () => {
            const flightController = new AbortController();
            const flightTimer = setTimeout(
              () => flightController.abort(),
              30_000,
            );
            try {
              const upstream = await fetchWithHeaderTimeout(
                url,
                {
                  headers: {
                    accept: "application/pdf,application/octet-stream",
                  },
                  ...IMMUTABLE_FETCH_CACHE,
                },
                flightController.signal,
              );
              if (!upstream.ok && upstream.status !== 206) {
                await upstream.body?.cancel();
                throw new Error("UPSTREAM_UNAVAILABLE");
              }
              const contentType = upstream.headers.get("content-type") ?? "";
              if (
                !contentType.toLowerCase().includes("pdf") &&
                !contentType.toLowerCase().includes("octet-stream")
              ) {
                await upstream.body?.cancel();
                throw new Error("INTEGRITY_CONTENT_TYPE");
              }
              const declaredLength = Number(
                upstream.headers.get("content-length"),
              );
              if (
                (Number.isFinite(declaredLength) &&
                  declaredLength > forkPdfSource.sizeBytes) ||
                !upstream.body
              ) {
                await upstream.body?.cancel();
                throw new Error("INTEGRITY_CHECK_FAILED");
              }
              const bounded = limitStream(
                upstream.body,
                forkPdfSource.sizeBytes,
              );
              const reader = bounded.getReader();
              const onFlightAbort = () => {
                void reader.cancel().catch(() => undefined);
              };
              flightController.signal.addEventListener("abort", onFlightAbort, {
                once: true,
              });
              const merged = new Uint8Array(forkPdfSource.sizeBytes);
              let offset = 0;
              try {
                for (;;) {
                  if (flightController.signal.aborted) {
                    throw new Error("UPSTREAM_UNAVAILABLE");
                  }
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (offset + value.byteLength > forkPdfSource.sizeBytes) {
                    await reader.cancel();
                    throw new Error("INTEGRITY_CHECK_FAILED");
                  }
                  merged.set(value, offset);
                  offset += value.byteLength;
                }
              } finally {
                flightController.signal.removeEventListener(
                  "abort",
                  onFlightAbort,
                );
                reader.releaseLock();
              }
              if (offset !== forkPdfSource.sizeBytes) {
                throw new Error("INTEGRITY_CHECK_FAILED");
              }
              const digest = await crypto.subtle.digest("SHA-256", merged);
              const actualHash = Array.from(new Uint8Array(digest), (value) =>
                value.toString(16).padStart(2, "0"),
              ).join("");
              if (actualHash !== forkPdfSource.sha256) {
                throw new Error("INTEGRITY_CHECK_FAILED");
              }
              const headers: [string, string][] = [];
              for (const header of [
                "content-length",
                "content-range",
                "accept-ranges",
                "etag",
              ]) {
                const value = upstream.headers.get(header);
                if (value) headers.push([header, value]);
              }
              return {
                status: upstream.status,
                body: merged.buffer as ArrayBuffer,
                headers,
              };
            } finally {
              clearTimeout(flightTimer);
            }
          })().finally(() => {
            if (inFlightForkPdf === flight) inFlightForkPdf = undefined;
          });
          inFlightForkPdf = flight;
        }
        const shared = await inFlightForkPdf;
        c.header("content-type", "application/pdf");
        c.header("cache-control", "public, max-age=31536000, immutable");
        c.header("cross-origin-resource-policy", "cross-origin");
        c.header(
          "access-control-expose-headers",
          "Accept-Ranges, Content-Length, Content-Range, ETag",
        );
        c.header("vary", "Range", { append: true });
        for (const [key, value] of shared.headers) c.header(key, value);
        return new Response(shared.body.slice(0), {
          status: shared.status,
          headers: c.res.headers,
        });
      }
      if (!/^bytes=\d+-\d*(?:,\s*\d+-\d*)*$/i.test(range.trim())) {
        return errorResponse(c, "VALIDATION_ERROR", "Range header is invalid");
      }
      const upstream = await fetchWithHeaderTimeout(
        url,
        {
          headers: {
            accept: "application/pdf,application/octet-stream",
            range,
          },
          ...IMMUTABLE_FETCH_CACHE,
        },
        c.req.raw.signal,
      );
      if (!upstream.ok && upstream.status !== 206) {
        await upstream.body?.cancel();
        return errorResponse(c, "UPSTREAM_UNAVAILABLE", "Fork PDF unavailable");
      }
      const contentType = upstream.headers.get("content-type") ?? "";
      if (
        !contentType.toLowerCase().includes("pdf") &&
        !contentType.toLowerCase().includes("octet-stream")
      ) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Fork PDF content type is invalid",
        );
      }
      const partial = upstream.status === 206;
      const declaredLength = Number(upstream.headers.get("content-length"));
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > forkPdfSource.sizeBytes
      ) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Fork PDF integrity check failed",
        );
      }
      if (!upstream.body) {
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Fork PDF integrity check failed",
        );
      }
      let body: ArrayBuffer | ReadableStream<Uint8Array> | null = partial
        ? limitStream(upstream.body, forkPdfSource.sizeBytes)
        : upstream.body;
      if (!partial) {
        const bounded = limitStream(upstream.body, forkPdfSource.sizeBytes);
        const reader = bounded.getReader();
        const merged = new Uint8Array(forkPdfSource.sizeBytes);
        let offset = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (offset + value.byteLength > forkPdfSource.sizeBytes) {
              await reader.cancel();
              return errorResponse(
                c,
                "INTEGRITY_ERROR",
                "Fork PDF integrity check failed",
              );
            }
            merged.set(value, offset);
            offset += value.byteLength;
          }
        } catch {
          return errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Fork PDF integrity check failed",
          );
        } finally {
          reader.releaseLock();
        }
        if (offset !== forkPdfSource.sizeBytes)
          return errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Fork PDF integrity check failed",
          );
        const digest = await crypto.subtle.digest("SHA-256", merged);
        const actualHash = Array.from(new Uint8Array(digest), (value) =>
          value.toString(16).padStart(2, "0"),
        ).join("");
        if (actualHash !== forkPdfSource.sha256)
          return errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Fork PDF integrity check failed",
          );
        body = merged.buffer as ArrayBuffer;
      }
      c.header("content-type", "application/pdf");
      c.header("cache-control", "public, max-age=31536000, immutable");
      c.header("cross-origin-resource-policy", "cross-origin");
      c.header(
        "access-control-expose-headers",
        "Accept-Ranges, Content-Length, Content-Range, ETag",
      );
      c.header("vary", "Range", { append: true });
      for (const header of [
        "content-length",
        "content-range",
        "accept-ranges",
        "etag",
      ]) {
        const value = upstream.headers.get(header);
        if (value) c.header(header, value);
      }
      return new Response(body, {
        status: upstream.status,
        headers: c.res.headers,
      });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === "INTEGRITY_CONTENT_TYPE") {
          return errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Fork PDF content type is invalid",
          );
        }
        if (error.message === "INTEGRITY_CHECK_FAILED") {
          return errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Fork PDF integrity check failed",
          );
        }
      }
      return errorResponse(c, "UPSTREAM_UNAVAILABLE", "Fork PDF unavailable");
    }
  });

  app.get("/api/v1/content/suara-sejati", async (c) => {
    try {
      const source = allowlistedTjcSource(c.env?.SUARA_SOURCE_URL);
      const { items, etag, generatedAt } = await suaraCache.get(
        source ?? "default",
        async () => {
          const items = await fetchSuaraSejati(source);
          return {
            items,
            etag: await contentEtag(items),
            generatedAt: new Date().toISOString(),
          };
        },
        deferContent(c),
      );
      c.header(
        "cache-control",
        "public, max-age=300, stale-while-revalidate=3600",
      );
      c.header("etag", etag);
      if (c.req.header("if-none-match") === etag) return c.body(null, 304);
      return c.json(
        SuaraSejatiFeedSchema.parse({
          source: "tjc.org",
          generatedAt,
          items,
        }),
      );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Suara Sejati source is unavailable",
      );
    }
  });

  app.get("/api/v1/content/:kind", async (c) => {
    const kind = ContentKindSchema.safeParse(c.req.param("kind"));
    if (!kind.success)
      return errorResponse(c, "VALIDATION_ERROR", "Unknown content kind");
    const items = content.filter((item) => item.kind === kind.data);
    const etag = `W/"${(await getCatalogEtag()).slice(3, -1)}-${kind.data}"`;
    c.header("etag", etag);
    c.header("cache-control", "public, max-age=60, stale-while-revalidate=300");
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json({ items });
  });

  app.get("/api/v1/chords/manifest", (c) => {
    const etag = `W/"${manifest.sourceCommit}"`;
    c.header("etag", etag);
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=3600",
    );
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    return c.json(manifest);
  });

  app.get("/api/v1/tts/edge/voices", async (c) => {
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=900",
    );
    const configured = c.env?.EDGE_TTS_VOICES_URL?.trim();
    // Without a voice gateway the relay still speaks these three, so the web
    // can offer a cloud voice instead of an empty catalog.
    if (!configured) return c.json({ voices: BUILT_IN_EDGE_VOICES });
    let endpoint: URL;
    try {
      endpoint = new URL(configured);
    } catch {
      return errorResponse(
        c,
        "INTERNAL_ERROR",
        "Edge speech voice catalog endpoint is invalid",
      );
    }
    if (endpoint.protocol !== "https:")
      return errorResponse(
        c,
        "FORBIDDEN",
        "Edge speech voice catalog endpoint must use HTTPS",
      );
    try {
      const upstream = await fetchWithHeaderTimeout(
        endpoint,
        { headers: { accept: "application/json" }, redirect: "manual" },
        c.req.raw.signal,
        10_000,
      );
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Edge speech voice catalog is unavailable",
        );
      }
      const body: unknown = await readBoundedJson(upstream, 512 * 1024).catch(
        () => undefined,
      );
      const parsed = EdgeTtsVoicesResponseSchema.safeParse(
        Array.isArray(body) ? { voices: body } : body,
      );
      return parsed.success
        ? c.json(parsed.data)
        : errorResponse(
            c,
            "INTEGRITY_ERROR",
            "Edge speech voice catalog is invalid",
          );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Edge speech voice catalog is unavailable",
      );
    }
  });

  app.post("/api/v1/tts/edge", async (c) => {
    c.header("cache-control", "no-store");
    const configured = c.env?.EDGE_TTS_URL?.trim();
    if (!configured) {
      // No relay: Azure Speech is the supported cloud service behind the same
      // voice names. Two bindings replace a self-hosted gateway; without them
      // the old "not configured" answer stands.
      const azureKey = c.env?.AZURE_SPEECH_KEY?.trim();
      const azureRegion = c.env?.AZURE_SPEECH_REGION?.trim();
      if (azureKey && azureRegion) {
        const azureRequest = EdgeTtsRequestSchema.safeParse(
          await c.req.json().catch(() => undefined),
        );
        if (!azureRequest.success)
          return errorResponse(
            c,
            "VALIDATION_ERROR",
            "Edge speech request is invalid",
          );
        try {
          const audio = await synthesizeAzureSpeech(azureRequest.data, {
            key: azureKey,
            region: azureRegion,
            signal: c.req.raw.signal,
          });
          c.header("content-type", "audio/mpeg");
          c.header("content-length", String(audio.byteLength));
          return new Response(audio, {
            status: 200,
            headers: c.res.headers,
          });
        } catch (error) {
          const status =
            error instanceof Error
              ? /^Azure speech failed \((\d{3})\)$/.exec(error.message)?.[1]
              : undefined;
          return errorResponse(
            c,
            "UPSTREAM_UNAVAILABLE",
            status
              ? `Azure speech is unavailable (HTTP ${status})`
              : "Azure speech is unavailable",
          );
        }
      }
      // No relay binding and no Azure keys: synthesize here. A Worker can open
      // the socket the browser cannot, so the same voice set works on the web
      // without extra infrastructure. EDGE_RELAY=off keeps an escape hatch.
      if (c.env?.EDGE_RELAY?.trim().toLowerCase() === "off")
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Edge compatibility speech is not configured",
        );
      const relayRequest = EdgeTtsRequestSchema.safeParse(
        await c.req.json().catch(() => undefined),
      );
      if (!relayRequest.success)
        return errorResponse(
          c,
          "VALIDATION_ERROR",
          "Edge speech request is invalid",
        );
      try {
        const audio = await synthesizeEdgeSpeech(relayRequest.data, {
          signal: c.req.raw.signal,
        });
        c.header("content-type", "audio/mpeg");
        c.header("content-length", String(audio.byteLength));
        return new Response(audio, { status: 200, headers: c.res.headers });
      } catch {
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Edge speech is unavailable",
        );
      }
    }
    let endpoint: URL;
    try {
      endpoint = new URL(configured);
    } catch {
      return errorResponse(
        c,
        "INTERNAL_ERROR",
        "Edge speech endpoint is invalid",
      );
    }
    if (endpoint.protocol !== "https:")
      return errorResponse(
        c,
        "FORBIDDEN",
        "Edge speech endpoint must use HTTPS",
      );
    const parsed = EdgeTtsRequestSchema.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!parsed.success)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "Edge speech request is invalid",
      );
    try {
      const upstream = await fetchWithHeaderTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            accept: "audio/mpeg",
            "content-type": "application/json",
          },
          body: JSON.stringify(parsed.data),
          redirect: "manual",
        },
        c.req.raw.signal,
        10_000,
      );
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Edge speech is unavailable",
        );
      }
      const contentType = upstream.headers.get("content-type") ?? "";
      if (!contentType.startsWith("audio/")) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Edge speech returned invalid media",
        );
      }
      const contentLength = Number(upstream.headers.get("content-length") ?? 0);
      if (contentLength > 10 * 1024 * 1024) {
        await upstream.body?.cancel();
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Edge speech media is too large",
        );
      }
      c.header("content-type", contentType);
      if (contentLength > 0) c.header("content-length", String(contentLength));
      if (!upstream.body)
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "Edge speech is unavailable",
        );
      return new Response(
        limitStream(
          upstream.body,
          10 * 1024 * 1024,
          contentLength > 0 ? contentLength : undefined,
        ),
        {
          status: 200,
          headers: c.res.headers,
        },
      );
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "Edge speech is unavailable",
      );
    }
  });

  app.post("/api/v1/auth/egys/google", async (c) => {
    c.header("cache-control", "no-store");
    const parsed = EgysGoogleLoginSchema.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!parsed.success)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "Google credential is invalid",
      );
    let upstream: Response | undefined;
    try {
      upstream = await requestEgysGoogleLogin(c, parsed.data.credential);
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "e-GYS login is unavailable",
      );
    }
    if (!upstream)
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "e-GYS is not configured for this deployment",
      );
    const payload: unknown = await upstream.json().catch(() => undefined);
    const rejected =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      payload.error === true;
    if (!upstream.ok || rejected)
      return errorResponse(
        c,
        "UNAUTHORIZED",
        egysGoogleRejectionMessage(payload),
      );
    const token =
      typeof payload === "object" &&
      payload !== null &&
      "token" in payload &&
      typeof payload.token === "string"
        ? payload.token.trim()
        : "";
    if (!isSafeSessionToken(token))
      return errorResponse(
        c,
        "INTEGRITY_ERROR",
        "e-GYS login returned no session token",
      );
    setCookie(c, "egys_session", token, egysSessionCookieOptions(c));
    return c.json({ ok: true });
  });

  // Live v1 provider callbacks. Tokens remain in the HttpOnly session cookie.
  const providerRequest = async (
    c: AppContext,
    path: string,
    data: Record<string, string>,
  ) => {
    const base = egysBase(c);
    if (!base) throw new Error("e-GYS is not configured");
    // The provider's own round trip sometimes passes eight seconds, and the old
    // `AbortSignal.timeout(8000)` surfaced as "Signal is aborted without
    // reason" in the account panel. Fifteen seconds plus an explicit message
    // keeps a slow provider diagnosable instead of opaque.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const onClientAbort = () => controller.abort();
    if (c.req.raw.signal.aborted) controller.abort();
    else
      c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type":
            path !== "/login/whatsapp-login-confirm"
              ? "application/json"
              : "application/x-www-form-urlencoded",
        },
        body:
          path !== "/login/whatsapp-login-confirm"
            ? JSON.stringify({ ...data, ismobile: 1 })
            : new URLSearchParams(data),
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (error) {
      if (controller.signal.aborted && !c.req.raw.signal.aborted)
        throw new ProviderRejection(504, "timeout 15 detik");
      throw error;
    } finally {
      clearTimeout(timer);
      c.req.raw.signal.removeEventListener("abort", onClientAbort);
    }
    const payload = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok || payload.error === true) {
      // Keep the upstream reason in the failure so a client diagnostic can show
      // exactly which field the provider rejected (phone format, expired code,
      // unknown reference) instead of one opaque message.
      // The provider's own client reads `errors[0].message` ("Wrong OTP.",
      // "Reference not found") and never fills `message` for a failed confirm,
      // so ignoring it left every rejection as "e-GYS 400:" with no reason.
      const errors = Array.isArray(payload.errors) ? payload.errors : [];
      const firstError = errors.find(
        (entry): entry is Record<string, unknown> =>
          typeof entry === "object" && entry !== null,
      );
      const reason =
        typeof payload.message === "string"
          ? payload.message
          : typeof payload.error === "string"
            ? payload.error
            : typeof firstError?.message === "string"
              ? firstError.message
              : "";
      const detail = reason.replace(/\s+/g, " ").slice(0, 160);
      throw new ProviderRejection(response.status, detail);
    }
    return payload;
  };
  const saveProviderSession = (
    c: AppContext,
    payload: Record<string, unknown>,
    options?: { clearWaReference?: boolean },
  ) => {
    const token = typeof payload.token === "string" ? payload.token.trim() : "";
    if (!isSafeSessionToken(token))
      return errorResponse(
        c,
        "UNAUTHORIZED",
        "e-GYS returned no valid session",
      );
    setCookie(c, "egys_session", token, egysSessionCookieOptions(c));
    if (options?.clearWaReference) {
      deleteCookie(c, "egys_wa_reference", egysSessionCookieOptions(c));
    }
    return c.json({ ok: true });
  };
  app.post("/api/v1/auth/egys/whatsapp/start", async (c) => {
    c.header("cache-control", "no-store");
    try {
      const payload = await providerRequest(
        c,
        "/login/whatsapp-login-request",
        {},
      );
      const parsed = z
        .object({
          referenceid: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/),
          mobilephone: z.string().regex(/^\+?[0-9]{6,20}$/),
          content: z.string().min(1).max(4096),
        })
        .safeParse({
          referenceid: payload.referenceid ?? payload.referenceId,
          mobilephone: payload.mobilephone ?? payload.mobilePhone,
          content: payload.content,
        });
      if (!parsed.success)
        return errorResponse(
          c,
          "INTEGRITY_ERROR",
          "Invalid WhatsApp login request",
        );
      setCookie(c, "egys_wa_reference", parsed.data.referenceid, {
        ...egysSessionCookieOptions(c),
        maxAge: 600,
      });
      return c.json(parsed.data);
    } catch (error) {
      const rejection = error instanceof ProviderRejection ? error : undefined;
      const suffix = rejection
        ? ` (e-GYS ${rejection.status}${rejection.detail ? `: ${rejection.detail}` : ""})`
        : "";
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        `WhatsApp login is unavailable${suffix}`,
      );
    }
  });
  app.get("/api/v1/auth/egys/whatsapp/track", async (c) => {
    const origin = c.req.header("origin");
    const queryReference = c.req.query("reference");
    const reference =
      getCookie(c, "egys_wa_reference") ??
      (typeof queryReference === "string" &&
      /^[a-zA-Z0-9_-]{1,200}$/.test(queryReference)
        ? queryReference
        : undefined);
    const base = egysBase(c);
    if (!origin || !originSet(c, defaultOrigins).has(origin))
      return errorResponse(c, "FORBIDDEN", "Tracking origin is not allowed");
    if (!reference || !/^[a-zA-Z0-9_-]{1,200}$/.test(reference) || !base)
      return errorResponse(
        c,
        "UNAUTHORIZED",
        "WhatsApp tracking session is unavailable",
      );
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "WebSocket connection required",
      );
    try {
      const response = await fetchWithHeaderTimeout(
        `${base}/wa-login/${encodeURIComponent(reference)}`,
        {
          headers: { Upgrade: "websocket", Origin: new URL(base).origin },
          redirect: "manual",
        },
        c.req.raw.signal,
        8_000,
      );
      const upstream = (
        response as Response & { webSocket?: WebSocket & { accept(): void } }
      ).webSocket;
      if (!upstream || response.status !== 101) {
        await response.body?.cancel();
        if (upstream) {
          try {
            upstream.close(1011, "Tracking unavailable");
          } catch {}
        }
        return errorResponse(
          c,
          "UPSTREAM_UNAVAILABLE",
          "WhatsApp tracking unavailable",
        );
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      const lifetimeTimer = setTimeout(() => {
        try {
          server.close(1000, "Tracking session expired");
        } catch {}
        try {
          upstream.close(1000, "Tracking session expired");
        } catch {}
      }, 150_000);
      const clearLifetime = () => clearTimeout(lifetimeTimer);
      upstream.addEventListener("message", (event) => {
        const data = event.data as unknown;
        let text: string | undefined;
        if (typeof data === "string") {
          if (data.length > 8192) return;
          text = data;
        } else if (data instanceof ArrayBuffer) {
          if (data.byteLength > 8192) return;
          text = WS_TEXT_DECODER.decode(data);
        } else if (ArrayBuffer.isView(data)) {
          if (data.byteLength > 8192) return;
          text = WS_TEXT_DECODER.decode(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
          );
        }
        if (text === undefined || text.length > 8192) return;
        try {
          server.send(text);
        } catch {
          clearLifetime();
          try {
            upstream.close();
          } catch {}
        }
      });
      upstream.addEventListener("close", (event) => {
        clearLifetime();
        const closeEvent = event as { code?: unknown; reason?: unknown };
        const rawCode =
          typeof closeEvent.code === "number" ? closeEvent.code : 1011;
        const code =
          rawCode === 1000 || (rawCode >= 3000 && rawCode <= 4999)
            ? rawCode
            : 1011;
        const reason =
          typeof closeEvent.reason === "string"
            ? closeEvent.reason.replace(/[\r\n]+/g, " ").slice(0, 120)
            : "";
        try {
          server.close(code, reason);
        } catch {}
      });
      upstream.addEventListener("error", () => {
        clearLifetime();
        try {
          server.close(1011, "Tracking unavailable");
        } catch {}
        try {
          upstream.close();
        } catch {}
      });
      server.addEventListener("close", () => {
        clearLifetime();
        try {
          upstream.close();
        } catch {}
      });
      server.addEventListener("error", () => {
        clearLifetime();
        try {
          upstream.close();
        } catch {}
      });
      // Install listeners before accepting so an immediately delivered message
      // cannot be missed on connection or reconnect.
      try {
        upstream.accept();
      } catch (acceptError) {
        clearLifetime();
        try {
          server.close(1011, "Tracking unavailable");
        } catch {}
        try {
          upstream.close();
        } catch {}
        throw acceptError;
      }
      // This is receive-only: callers cannot send arbitrary messages upstream.
      return new Response(null, { status: 101, webSocket: client });
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "WhatsApp tracking unavailable",
      );
    }
  });

  app.post("/api/v1/auth/egys/whatsapp/confirm", async (c) => {
    c.header("cache-control", "no-store");
    const parsed = z
      .object({
        otp: z.string().regex(/^[0-9]{4,12}$/),
        mobilephone: z.string().regex(/^\+?[0-9]{6,20}$/),
        // The reference rides in the body because a partitioned cookie is not
        // guaranteed to travel between the app origin and this worker domain
        // (Chrome/Firefox/Safari differ). The cookie stays authoritative.
        referenceid: z
          .string()
          .regex(/^[a-zA-Z0-9_-]{1,200}$/)
          .optional(),
      })
      .safeParse(await c.req.json().catch(() => undefined));
    const referenceid = parsed.success
      ? (getCookie(c, "egys_wa_reference") ?? parsed.data.referenceid)
      : undefined;
    if (!parsed.success)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "WhatsApp code or phone number is invalid",
      );
    if (!referenceid)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "WhatsApp login request expired or was not started in this browser. Send the WhatsApp message again.",
      );
    try {
      const payload = await providerRequest(
        c,
        "/login/whatsapp-login-confirm",
        {
          // Exactly the fields the provider's own login page posts
          // (`{referenceid, otp, mobilephone}`). `ismobile` was our addition;
          // the live client never sends it, and an unknown field is one more
          // reason the provider can refuse a code we cannot see from here.
          referenceid,
          otp: parsed.data.otp,
          mobilephone: parsed.data.mobilephone,
        },
      );
      return saveProviderSession(c, payload, { clearWaReference: true });
    } catch (error) {
      const rejection = error instanceof ProviderRejection ? error : undefined;
      const suffix = rejection
        ? ` (e-GYS ${rejection.status}${rejection.detail ? `: ${rejection.detail}` : ""})`
        : "";
      return errorResponse(
        c,
        "UNAUTHORIZED",
        `WhatsApp code could not be verified${suffix}`,
      );
    }
  });
  app.post("/api/v1/auth/egys/apple", async (c) => {
    c.header("cache-control", "no-store");
    const parsed = z
      .object({
        code: z.string().min(1).max(8192),
        id_token: z.string().min(1).max(16384),
      })
      .safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "Apple authorization is invalid",
      );
    try {
      return saveProviderSession(
        c,
        await providerRequest(c, "/auth/apple/callback", {
          ...parsed.data,
          ismobile: "1",
        }),
      );
    } catch {
      return errorResponse(
        c,
        "UNAUTHORIZED",
        "Apple login could not be verified",
      );
    }
  });

  app.post("/api/v1/auth/logout", async (c) => {
    c.header("cache-control", "no-store");
    deleteCookie(c, "egys_session", egysSessionCookieOptions(c));
    deleteCookie(c, "egys_wa_reference", egysSessionCookieOptions(c));
    deleteCookie(c, "PHPSESSID", egysSessionCookieOptions(c));
    return c.body(null, 204);
  });

  app.get("/api/v1/account/profile", async (c) => {
    c.header("cache-control", "no-store");
    if (!c.req.header("authorization") && !c.req.header("cookie"))
      return errorResponse(c, "UNAUTHORIZED", "No active session");
    if (!egysBase(c)) return c.json({ profile: null });
    let legacy: Response;
    try {
      legacy = await proxyEgysJson(c, "users/profile");
    } catch {
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "e-GYS profile service is temporarily unavailable",
      );
    }
    if (!legacy.ok) {
      if (legacy.status === 401 || legacy.status === 403) {
        return errorResponse(c, "UNAUTHORIZED", "No active session");
      }
      return errorResponse(
        c,
        "UPSTREAM_UNAVAILABLE",
        "e-GYS profile service is temporarily unavailable",
      );
    }
    const profile = normalizeEgysV1Profile(
      await legacy.json().catch(() => undefined),
    );
    return profile
      ? c.json({ profile })
      : errorResponse(
          c,
          "INTEGRITY_ERROR",
          "e-GYS v1 profile response is invalid",
        );
  });

  app.post("/api/v1/report", async (c) => {
    c.header("cache-control", "no-store");
    const contentLength = Number(c.req.header("content-length") ?? 0);
    if (contentLength > 64_000)
      return errorResponse(
        c,
        "VALIDATION_ERROR",
        "Report payload is too large",
      );
    let rawJson: unknown;
    try {
      const body = c.req.raw.body;
      if (body) {
        const text = await new Response(limitStream(body, 64_000)).text();
        rawJson = JSON.parse(text);
      } else {
        rawJson = await c.req.json();
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("exceeds manifest size")
      ) {
        return errorResponse(
          c,
          "VALIDATION_ERROR",
          "Report payload is too large",
        );
      }
      rawJson = undefined;
    }
    const parsed = ReportSchema.safeParse(rawJson);
    if (!parsed.success)
      return errorResponse(c, "VALIDATION_ERROR", "Report payload is invalid");
    // There is no durable report sink in the current deployment contract.
    // Never acknowledge a report that would otherwise disappear when this
    // request ends; the web client keeps the user's sanitized draft on any
    // non-2xx response and can retry after a sink is configured.
    return errorResponse(
      c,
      "UPSTREAM_UNAVAILABLE",
      "Report submission is not configured",
    );
  });

  app.get("/api/v1/meta/egys", (c) =>
    c.json({
      sourceRepo: "Gereja-Yesus-Sejati/egys",
      sourceCommit: c.env?.EGYS_UPSTREAM_COMMIT?.trim() || egysUpstreamCommit,
      openApi: egysOpenApiContract,
    }),
  );

  app.notFound((c) => errorResponse(c, "NOT_FOUND", "Route not found"));
  app.onError((error, c) => {
    console.error(error);
    return errorResponse(c, "INTERNAL_ERROR", "Unexpected server error");
  });
  return app;
}

export const app = createApp({
  allowedOrigins: [
    "https://gyspnk.github.io",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5174",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://localhost:8787",
    "http://127.0.0.1:8787",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
  ],
  chordManifest: generatedChordManifest,
  content: [],
});

export default app;
