import {
  featuredThumbnailUrl,
  isTjcUrl,
  type FeaturedMedia,
} from "@gys/contracts/publisher-media";
import { SuaraSejatiPostSchema, type SuaraSejatiPost } from "@gys/contracts";
import { htmlToText } from "./article.js";

const SOURCE =
  "https://tjc.org/id/wp-json/wp/v2/posts?categories=194&per_page=100&orderby=date&order=desc&_embed=wp:featuredmedia";
const PAGE_SIZE = 100;
const MAX_PAGES = 15;
const MAX_REDIRECTS = 3;

function stripHtml(value: string) {
  return htmlToText(value).replace(/\s+/g, " ").trim();
}

async function fetchAllowlistedJson(
  url: string,
  signal: AbortSignal,
): Promise<Response> {
  if (!isTjcUrl(url)) throw new Error("Suara Sejati source is not allowlisted");
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(currentUrl, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("Suara Sejati source redirect limit exceeded");
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isTjcUrl(nextUrl))
        throw new Error("Suara Sejati source redirected outside the allowlist");
      currentUrl = nextUrl;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Suara Sejati source returned ${response.status}`);
    }
    if (response.url && !isTjcUrl(response.url)) {
      await response.body?.cancel();
      throw new Error("Suara Sejati source redirected outside the allowlist");
    }
    return response;
  }
  throw new Error("Suara Sejati source redirect limit exceeded");
}

function normalizeSuaraItem(
  item: unknown,
  fallbackIndex: number,
): SuaraSejatiPost | undefined {
  if (!item || typeof item !== "object") return undefined;
  const post = item as {
    id?: unknown;
    date?: unknown;
    link?: unknown;
    slug?: unknown;
    title?: { rendered?: unknown };
    excerpt?: { rendered?: unknown };
    _embedded?: {
      [key: string]: FeaturedMedia[] | undefined;
    };
  };
  const title =
    typeof post.title?.rendered === "string"
      ? stripHtml(post.title.rendered)
      : "";
  const excerpt =
    typeof post.excerpt?.rendered === "string"
      ? stripHtml(post.excerpt.rendered)
      : "";
  const url = typeof post.link === "string" ? post.link : "";
  const parsedDate =
    typeof post.date === "string" ? new Date(post.date) : undefined;
  const publishedAt =
    parsedDate && !Number.isNaN(parsedDate.getTime())
      ? parsedDate.toISOString()
      : undefined;
  if (!title || !excerpt || !isTjcUrl(url) || !publishedAt) return undefined;
  const imageUrl = featuredThumbnailUrl(
    post._embedded?.["wp:featuredmedia"]?.[0],
  );
  const parsed = SuaraSejatiPostSchema.safeParse({
    id:
      typeof post.slug === "string"
        ? post.slug
        : `suara-${String(post.id ?? fallbackIndex)}`,
    title,
    excerpt,
    url,
    ...(imageUrl ? { imageUrl } : {}),
    publishedAt,
    source: "tjc.org",
  });
  return parsed.success ? parsed.data : undefined;
}

export async function fetchSuaraSejati(
  sourceUrl = SOURCE,
): Promise<SuaraSejatiPost[]> {
  if (!isTjcUrl(sourceUrl))
    throw new Error("Suara Sejati source is not allowlisted");
  const source = new URL(sourceUrl);
  const signal = AbortSignal.timeout(15_000);
  source.searchParams.set("per_page", String(PAGE_SIZE));
  const posts: SuaraSejatiPost[] = [];
  const seen = new Set<string>();
  const MAX_JSON_BYTES = 4 * 1024 * 1024;
  const readBoundedJson = async (response: Response): Promise<unknown> => {
    const lengthHeader = Number(response.headers.get("content-length"));
    if (Number.isFinite(lengthHeader) && lengthHeader > MAX_JSON_BYTES) {
      await response.body?.cancel();
      throw new Error("Suara Sejati response exceeds size limit");
    }
    if (!response.body) return [];
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) {
          await reader.cancel();
          throw new Error("Suara Sejati response exceeds size limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  };
  const fetchPage = async (pageNumber: number) => {
    const pageUrl = new URL(source.toString());
    pageUrl.searchParams.set("page", String(pageNumber));
    const response = await fetchAllowlistedJson(pageUrl.toString(), signal);
    const value: unknown = await readBoundedJson(response);
    if (!Array.isArray(value)) {
      if (pageNumber === 1) return { value: [], headerPages: 0 };
      throw new Error("Suara Sejati source returned an invalid page");
    }
    const headerPages = Number(response.headers.get("x-wp-totalpages"));
    return { value, headerPages };
  };
  const appendPage = (items: unknown[]) => {
    for (const item of items) {
      const normalized = normalizeSuaraItem(item, posts.length);
      if (normalized && !seen.has(normalized.id)) {
        seen.add(normalized.id);
        posts.push(normalized);
      }
    }
  };

  const first = await fetchPage(1);
  if (Number.isInteger(first.headerPages) && first.headerPages > MAX_PAGES)
    throw new Error("Suara Sejati source returned too many pages");
  if (first.value.length === 0) return [];
  appendPage(first.value);

  if (Number.isInteger(first.headerPages) && first.headerPages > 0) {
    const totalPages = first.headerPages;
    if (totalPages > 1) {
      const pageNumbers = Array.from(
        { length: totalPages - 1 },
        (_, index) => index + 2,
      );
      const results = new Array<unknown[]>(pageNumbers.length);
      let cursor = 0;
      const concurrency = Math.min(4, pageNumbers.length);
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (cursor < pageNumbers.length) {
            const slot = cursor++;
            const pageResult = await fetchPage(pageNumbers[slot]!);
            if (
              Number.isInteger(pageResult.headerPages) &&
              pageResult.headerPages > MAX_PAGES
            )
              throw new Error("Suara Sejati source returned too many pages");
            results[slot] = pageResult.value;
          }
        }),
      );
      for (const pageItems of results) appendPage(pageItems);
    }
  } else if (first.value.length >= PAGE_SIZE) {
    for (let page = 2; page <= MAX_PAGES; page += 1) {
      const current = await fetchPage(page);
      if (
        Number.isInteger(current.headerPages) &&
        current.headerPages > MAX_PAGES
      )
        throw new Error("Suara Sejati source returned too many pages");
      if (current.value.length === 0) break;
      appendPage(current.value);
      if (current.value.length < PAGE_SIZE) break;
    }
  }
  return posts.sort((left, right) =>
    right.publishedAt.localeCompare(left.publishedAt),
  );
}
