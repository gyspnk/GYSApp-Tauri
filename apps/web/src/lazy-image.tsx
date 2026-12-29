import { useEffect, useRef, useState } from "react";
import { translate, type Locale } from "./i18n.js";
import { getCoverDataUri } from "./cover-generator.js";
import { pickSmallCandidate } from "./srcset.js";

const BROKEN_KEY = "gys-broken-images-v1";
const BROKEN_TTL_MS = 7 * 24 * 60 * 60_000;

let cachedBrokenStorage: Storage | undefined;
let cachedBrokenRaw: string | null | undefined;
let cachedBrokenEntries: Array<{ u: string; t: number }> | undefined;

function readBrokenImageEntries(
  now = Date.now(),
): Array<{ u: string; t: number }> {
  try {
    const storage = localStorage;
    const raw = storage.getItem(BROKEN_KEY);
    if (
      cachedBrokenStorage === storage &&
      cachedBrokenRaw === raw &&
      cachedBrokenEntries
    ) {
      return cachedBrokenEntries.filter(
        (entry) => now - entry.t < BROKEN_TTL_MS,
      );
    }
    const entries: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries)) return [];
    const valid = entries.filter(
      (entry): entry is { u: string; t: number } =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as { u?: unknown }).u === "string" &&
        typeof (entry as { t?: unknown }).t === "number",
    );
    cachedBrokenStorage = storage;
    cachedBrokenRaw = raw;
    cachedBrokenEntries = valid;
    return valid.filter((entry) => now - entry.t < BROKEN_TTL_MS);
  } catch {
    return [];
  }
}

export function readBrokenImages(now = Date.now()): Set<string> {
  return new Set(readBrokenImageEntries(now).map((entry) => entry.u));
}

export function rememberBrokenImage(url: string): void {
  try {
    const now = Date.now();
    const entries = readBrokenImageEntries(now);
    if (entries.some((entry) => entry.u === url)) return;
    entries.push({ u: url, t: now });
    const bounded = entries.slice(-60);
    const storage = localStorage;
    const serialized = JSON.stringify(bounded);
    storage.setItem(BROKEN_KEY, serialized);
    cachedBrokenStorage = storage;
    cachedBrokenRaw = serialized;
    cachedBrokenEntries = bounded;
  } catch {
    // Storage can be full or blocked; the fallback chain still works.
  }
}

export type LazyImageState = "loading" | "loaded" | "missing" | "error";

export function getLazyImageState(
  src: string | undefined,
  loaded: boolean,
  error: boolean,
): LazyImageState {
  if (!src) return "missing";
  if (error) return "error";
  return loaded ? "loaded" : "loading";
}

function resolveOriginalImageUrl(
  src?: string,
  fullSize = false,
): string | undefined {
  if (!src) return undefined;
  if (src.startsWith("data:") || src.startsWith("blob:") || src.startsWith("/"))
    return src;
  try {
    const url = new URL(src);
    const stripWordPressSize = (pathname: string) =>
      fullSize ? pathname.replace(/-\d+x\d+(?=\.[^./]+$)/i, "") : pathname;
    if (
      ["tjc.org", "www.tjc.org"].includes(url.hostname.toLowerCase()) &&
      url.pathname.startsWith("/id/wp-content/uploads/")
    ) {
      return `https://tjcorguploads.s3.amazonaws.com/tjcorg${stripWordPressSize(url.pathname.replace(/^\/id/, ""))}${url.search}`;
    }
    if (
      url.hostname.toLowerCase() === "tjcorguploads.s3.amazonaws.com" &&
      url.pathname.startsWith("/tjcorg/wp-content/uploads/")
    ) {
      url.pathname = stripWordPressSize(url.pathname);
      return url.toString();
    }
  } catch {
    return src;
  }
  return src;
}

function imageProxyBase(): string | undefined {
  const configured = import.meta.env.VITE_BFF_BASE_URL?.trim();
  const isCrossPortLocalhost =
    typeof window !== "undefined" &&
    Boolean(
      configured &&
      (configured.includes("127.0.0.1") || configured.includes("localhost")) &&
      !configured.includes(`:${window.location.port}`),
    );
  if (configured && !isCrossPortLocalhost) return configured;
  if (import.meta.env.DEV && typeof window !== "undefined") {
    return window.location.origin;
  }
  return undefined;
}

export function resolveProxiedImageUrl(src?: string): string | undefined {
  const original = resolveOriginalImageUrl(src);
  if (!original || original.startsWith("data:") || original.startsWith("blob:"))
    return original;
  const proxyBase = imageProxyBase();
  if (!proxyBase || !/^https:\/\//i.test(original)) return original;
  const proxy = new URL("/api/v1/content/image", proxyBase);
  proxy.searchParams.set("url", original);
  return proxy.toString();
}

export function LazyImage(props: Parameters<typeof ImageContent>[0]) {
  return <ImageContent key={props.src ?? ""} {...props} />;
}

function ImageContent({
  locale = "id",
  src,
  alt,
  className = "",
  wrapperClassName = "",
  loading = "lazy",
  decoding = "async",
  fallbackTitle,
  fallbackCategory,
  fallbackCategoryKey,
  fetchPriority,
  onLoad,
  imageSrcSet,
  sizes,
  preferSmall = false,
}: {
  locale?: Locale;
  src?: string | undefined;
  alt: string;
  className?: string | undefined;
  wrapperClassName?: string | undefined;
  loading?: "eager" | "lazy" | undefined;
  decoding?: "async" | "sync" | "auto" | undefined;
  fallbackTitle?: string | undefined;
  fallbackCategory?: string | undefined;
  fallbackCategoryKey?: string | undefined;
  fetchPriority?: "high" | "low" | "auto" | undefined;
  onLoad?: (() => void) | undefined;
  imageSrcSet?: string | undefined;
  sizes?: string | undefined;
  /** Use the narrowest responsive candidate (metered or slow connections). */
  preferSmall?: boolean | undefined;
}) {
  const smallest = preferSmall ? pickSmallCandidate(imageSrcSet) : undefined;
  const primary = smallest ?? src;
  const candidates = [
    ...new Set(
      [
        resolveProxiedImageUrl(primary),
        resolveOriginalImageUrl(primary),
        resolveOriginalImageUrl(primary, true),
        primary,
      ].filter((value): value is string => Boolean(value)),
    ),
  ];
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  // A size variant that 404s once is remembered for a week, so revisits start
  // on the working fallback instead of flashing the skeleton again.
  const [attempt, setAttempt] = useState(() =>
    candidates.length > 1 &&
    candidates[0] &&
    readBrokenImages().has(candidates[0])
      ? 1
      : 0,
  );
  const imageRef = useRef<HTMLImageElement>(null);
  const effectiveSrc = candidates[attempt];
  // The responsive list only describes the first candidate; the fallbacks are
  // different files with no descriptors.
  const responsive =
    effectiveSrc === candidates[0] && !smallest ? imageSrcSet : undefined;
  const effectiveSrcSet = responsive
    ?.split(",")
    .map((entry) => {
      const [url, descriptor] = entry.trim().split(/\s+/);
      const proxied = url ? resolveProxiedImageUrl(url) : undefined;
      return proxied && descriptor ? `${proxied} ${descriptor}` : null;
    })
    .filter((entry): entry is string => Boolean(entry))
    .join(", ");
  const imageFailed = () => {
    const failed = candidates[attempt];
    if (failed) rememberBrokenImage(failed);
    if (attempt + 1 < candidates.length) {
      setLoaded(false);
      setAttempt(attempt + 1);
    } else setError(true);
  };
  const fallbackMark = (fallbackTitle ?? "GYS")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase();

  useEffect(() => {
    const image = imageRef.current;
    // Cached images may finish before React observes the load event.
    setLoaded(Boolean(image?.complete && image.naturalWidth > 0));
    setError(false);
    if (image?.complete && image.currentSrc && image.naturalWidth === 0)
      imageFailed();
  }, [effectiveSrc]);

  useEffect(() => {
    if (!error) return;
    const retry = () => {
      setAttempt(0);
      setError(false);
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [error]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const imageState = getLazyImageState(effectiveSrc, loaded, error);

  return (
    <div
      className={`img-skeleton-wrapper ${wrapperClassName}`}
      data-image-state={imageState}
      aria-busy={imageState === "loading"}
    >
      {!loaded && !error && effectiveSrc && (
        <div className="img-skeleton-shimmer" aria-hidden="true">
          <div className="img-loading-bar" />
        </div>
      )}
      {!effectiveSrc || error ? (
        <div
          className={`img-fallback-placeholder ${error ? "is-error" : "is-missing"}`}
          role="img"
          aria-label={translate(
            locale,
            error ? "image.previewError" : "image.previewMissing",
            { title: alt },
          )}
        >
          {fallbackTitle ? (
            <img
              className="img-fallback-art"
              src={getCoverDataUri({
                title: fallbackTitle,
                category: fallbackCategoryKey ?? fallbackCategory,
              })}
              alt=""
              aria-hidden="true"
            />
          ) : (
            <strong aria-hidden="true">{fallbackMark || "GYS"}</strong>
          )}
          {!fallbackTitle && fallbackCategory && (
            <small>{fallbackCategory}</small>
          )}
        </div>
      ) : (
        <img
          ref={imageRef}
          src={effectiveSrc}
          srcSet={effectiveSrcSet || undefined}
          sizes={effectiveSrcSet ? sizes : undefined}
          alt={alt}
          className={`${className} img-with-skeleton ${loaded ? "is-loaded" : ""}`}
          loading={loading}
          decoding={decoding}
          fetchPriority={fetchPriority}
          onLoad={async (event) => {
            const image = event.currentTarget;
            // Reveal a decoded bitmap inside its reserved frame; its natural
            // dimensions never change the card's layout.
            await image.decode?.().catch(() => undefined);
            if (
              !mountedRef.current ||
              imageRef.current !== image ||
              (image.src !== effectiveSrc &&
                image.getAttribute("src") !== effectiveSrc)
            )
              return;
            setLoaded(true);
            setError(false);
            onLoad?.();
          }}
          onError={imageFailed}
        />
      )}
    </div>
  );
}
