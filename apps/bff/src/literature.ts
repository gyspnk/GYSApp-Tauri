import {
  LiteratureCatalogSchema,
  type LiteratureCategory,
  type LiteratureCatalog,
  type LiteratureItem,
} from "@gys/contracts";
import { htmlToText } from "./article.js";

const SOURCE = "https://tjc.org/id/literatur/";
const BOOK_SOURCE = "https://tjc.org/id/literatur/buku/";
const UNDATED_RESOURCE_VERSION = "1970-01-01T00:00:00.000Z";
const LITERATURE_HOSTS = new Set([
  "tjc.org",
  "www.tjc.org",
  "tjcorguploads.s3.amazonaws.com",
]);
const sections: Array<[LiteratureCategory, string]> = [
  ["kesaksian", "posts-table-1"],
  ["warta", "posts-table-2"],
  ["pelita-kecil", "posts-table-3"],
  ["panduan", "tb_9pdq304"],
];

function decode(value: string) {
  return htmlToText(value).replace(/\s+/g, " ").trim();
}

function absolute(value: string, base = SOURCE): string | undefined {
  const cleaned = decode(value)
    .replace(/^http:\/\//i, "https://")
    .replace(/[\"\u0000]/g, "");
  try {
    if (cleaned.startsWith("../")) {
      return new URL(cleaned.slice(3), "https://tjc.org/id/").toString();
    }
    return new URL(cleaned, base).toString();
  } catch {
    return undefined;
  }
}

function sourceDate(value: string | undefined) {
  if (!value) return undefined;
  const normalized = value.trim().replace(/\//g, "-");
  const candidate =
    normalized.length === 10 ? `${normalized}T00:00:00.000Z` : normalized;
  const parsed = new Date(
    candidate.includes("T") ? candidate : `${candidate}Z`,
  );
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function isLiteratureUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      LITERATURE_HOSTS.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function formatFor(url: string, title: string): LiteratureItem["format"] {
  if (/\.pdf(?:$|[?#])/i.test(url)) return "pdf";
  if (/\b(?:edisi|buletin|warta|pelita)\b/i.test(title)) return "issue";
  return "article";
}

function itemFrom(
  category: LiteratureCategory,
  href: string,
  rawTitle: string,
  generatedAt: string,
  publishedAt?: string,
  base = SOURCE,
): LiteratureItem | undefined {
  const url = absolute(href, base);
  const title = decode(rawTitle);
  if (!url || !title || !isLiteratureUrl(url)) return undefined;
  return {
    id: `${category}-${encodeURIComponent(url).replace(/%/g, "-")}`,
    category,
    title,
    description: "",
    url,
    format: formatFor(url, title),
    ...(publishedAt ? { publishedAt } : {}),
    updatedAt: publishedAt ?? UNDATED_RESOURCE_VERSION,
    source: "tjc.org",
  };
}

function rows(block: string) {
  return [...block.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gis)]
    .map((match) => match[1])
    .filter((value): value is string => Boolean(value));
}

function parseSection(
  html: string,
  category: LiteratureCategory,
  marker: string,
  generatedAt: string,
  base = SOURCE,
) {
  const start =
    marker.startsWith("posts-") || marker.startsWith("table_")
      ? html.indexOf(`id="${marker}"`)
      : html.indexOf(`module module-accordion ${marker}`);
  if (start < 0) return [];
  const end = html.indexOf("</table>", start);
  const block = html.slice(start, end > start ? end : html.length);
  const parsed: LiteratureItem[] = [];
  for (const row of rows(block)) {
    const link = row.match(/<a[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>/is);
    if (!link) continue;
    const cells = [...row.matchAll(/<td\b[^>]*>(.*?)<\/td>/gis)].map((match) =>
      decode(match[1] ?? ""),
    );
    const href = link[1];
    const rawTitle = link[2];
    if (!href || !rawTitle) continue;
    const timestamp = cells.find((cell) =>
      /\d{4}[-/]\d{2}[-/]\d{2}/.test(cell),
    );
    const item = itemFrom(
      category,
      href,
      rawTitle,
      generatedAt,
      sourceDate(timestamp),
      base,
    );
    if (item) parsed.push(item);
  }
  if (parsed.length) return parsed;
  for (const match of block.matchAll(
    /<a[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>/gis,
  )) {
    const href = match[1];
    const rawTitle = match[2];
    if (!href || !rawTitle) continue;
    const item = itemFrom(
      category,
      href,
      rawTitle,
      generatedAt,
      undefined,
      base,
    );
    if (item) parsed.push(item);
  }
  return parsed;
}

const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 4 * 1024 * 1024;

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const lengthHeader = Number(response.headers.get("content-length"));
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel();
    throw new Error("literature source response exceeds size limit");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("literature source response exceeds size limit");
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
  return new TextDecoder().decode(bytes);
}

async function readHtml(url: string) {
  if (!isLiteratureUrl(url))
    throw new Error("literature source is not allowlisted");
  const signal = AbortSignal.timeout(8000);
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(currentUrl, {
      headers: { accept: "text/html" },
      redirect: "manual",
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("literature source redirect limit exceeded");
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isLiteratureUrl(nextUrl))
        throw new Error("literature source redirected outside the allowlist");
      currentUrl = nextUrl;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`literature source returned ${response.status}`);
    }
    if (response.url && !isLiteratureUrl(response.url)) {
      await response.body?.cancel();
      throw new Error("literature source redirected outside the allowlist");
    }
    return readBoundedText(response, MAX_HTML_BYTES);
  }
  throw new Error("literature source redirect limit exceeded");
}

export async function fetchLiteratureCatalog(
  sourceUrl = SOURCE,
): Promise<LiteratureCatalog> {
  const generatedAt = new Date().toISOString();
  const [html, bookItems] = await Promise.all([
    readHtml(sourceUrl),
    readHtml(BOOK_SOURCE)
      .then((bookHtml) =>
        parseSection(bookHtml, "buku", "table_1", generatedAt, BOOK_SOURCE),
      )
      .catch(() => []),
  ]);
  const items: LiteratureItem[] = [];
  for (const [category, marker] of sections) {
    items.push(...parseSection(html, category, marker, generatedAt));
  }
  // A failed optional book index never discards the main catalogue.
  items.push(...bookItems);
  const unique = [...new Map(items.map((item) => [item.id, item])).values()];
  return LiteratureCatalogSchema.parse({
    source: "tjc.org",
    generatedAt,
    items: unique,
  });
}
