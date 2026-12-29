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
  let page = 1;
  let totalPages = 1;
  while (page <= totalPages && page <= MAX_PAGES) {
    source.searchParams.set("page", String(page));
    const response = await fetchAllowlistedJson(source.toString(), signal);
    const value: unknown = await response.json();
    if (!Array.isArray(value)) {
      if (page === 1) return [];
      throw new Error("Suara Sejati source returned an invalid page");
    }
    for (const item of value) {
      const normalized = normalizeSuaraItem(item, posts.length);
      if (normalized && !seen.has(normalized.id)) {
        seen.add(normalized.id);
        posts.push(normalized);
      }
    }
    const headerPages = Number(response.headers.get("x-wp-totalpages"));
    if (Number.isInteger(headerPages) && headerPages > 0) {
      if (headerPages > MAX_PAGES)
        throw new Error("Suara Sejati source returned too many pages");
      totalPages = headerPages;
    } else {
      totalPages = value.length < PAGE_SIZE ? page : page + 1;
    }
    if (value.length === 0) break;
    page += 1;
  }
  return posts.sort((left, right) =>
    right.publishedAt.localeCompare(left.publishedAt),
  );
}
