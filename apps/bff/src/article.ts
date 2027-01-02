import { OnlineArticleSchema, type OnlineArticle } from "@gys/contracts";

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);
const SKIP_TAGS = new Set([
  "canvas",
  "embed",
  "iframe",
  "object",
  "script",
  "style",
  "svg",
  "template",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  hellip: "…",
  nbsp: " ",
  quot: '"',
  raquo: "»",
  laquo: "«",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  ndash: "–",
  mdash: "—",
  middot: "·",
};

function codePointToChar(value: number): string | undefined {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : undefined;
}

const STRICT_ENTITY_RE =
  /^&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,31}));$/i;

function asciiLower(value: string): string {
  return value.replace(/[A-Z]+/g, (segment) => segment.toLowerCase());
}

function decodeEntity(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi,
    (whole, decimal: string, hexadecimal: string, named: string) => {
      if (decimal) {
        return codePointToChar(Number(decimal)) ?? whole;
      }
      if (hexadecimal) {
        return codePointToChar(Number.parseInt(hexadecimal, 16)) ?? whole;
      }
      return NAMED_ENTITIES[asciiLower(named)] ?? whole;
    },
  );
}

function isTagBoundary(char: string | undefined): boolean {
  return (
    char === ">" ||
    char === "/" ||
    char === " " ||
    char === "\t" ||
    char === "\n" ||
    char === "\r" ||
    char === "\f"
  );
}

function findOpeningTag(lower: string, name: string, from = 0): number {
  const needle = `<${name}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const pos = lower.indexOf(needle, searchFrom);
    if (pos < 0) return -1;
    if (isTagBoundary(lower[pos + needle.length])) return pos;
    searchFrom = pos + needle.length;
  }
  return -1;
}

function findMatchingTagEnd(
  html: string,
  lower: string,
  name: string,
  contentStart: number,
): number {
  const openNeedle = `<${name}`;
  const closeNeedle = `</${name}`;
  let depth = 1;
  let index = contentStart;
  while (index < lower.length) {
    const nextOpen = lower.indexOf(openNeedle, index);
    const nextClose = lower.indexOf(closeNeedle, index);
    if (nextClose < 0) return -1;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      if (isTagBoundary(lower[nextOpen + openNeedle.length])) {
        const end = tagEnd(html, nextOpen);
        const selfClosing = /\/\s*>$/.test(html.slice(nextOpen, end + 1));
        if (!selfClosing) depth += 1;
        index = end + 1;
        continue;
      }
      index = nextOpen + openNeedle.length;
      continue;
    }
    if (isTagBoundary(lower[nextClose + closeNeedle.length])) {
      depth -= 1;
      if (depth === 0) return nextClose;
    }
    index = nextClose + closeNeedle.length;
  }
  return -1;
}

function findDivByClass(
  html: string,
  lower: string,
  className: string,
): string | undefined {
  const target = asciiLower(className);
  let searchFrom = 0;
  while (searchFrom < lower.length) {
    const opening = findOpeningTag(lower, "div", searchFrom);
    if (opening < 0) return undefined;
    const end = tagEnd(html, opening);
    const tagLower = lower.slice(opening, end + 1);
    const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tagLower);
    const classes = (classMatch?.[1] ?? classMatch?.[2] ?? "").split(/\s+/);
    if (classes.includes(target)) {
      const close = findMatchingTagEnd(html, lower, "div", end + 1);
      return close > end ? html.slice(end + 1, close) : html.slice(end + 1);
    }
    searchFrom = end + 1;
  }
  return undefined;
}

function tagEnd(value: string, start: number): number {
  let quote = "";
  for (let index = start + 1; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return value.length - 1;
}

function tagInfo(value: string): {
  name: string;
  closing: boolean;
  selfClosing: boolean;
} {
  const inner = value
    .slice(1, -1)
    .trim()
    .replace(/^!DOCTYPE\b[^]*$/i, "")
    .trim();
  const closing = inner.startsWith("/");
  const withoutSlash = inner.replace(/^\//, "");
  const name = asciiLower(withoutSlash.split(/\s|\//, 1)[0] ?? "");
  return { name, closing, selfClosing: /\/\s*$/.test(inner) };
}

function extractContainer(html: string): string {
  const lower = asciiLower(html);
  for (const candidate of ["article", "main"]) {
    const opening = findOpeningTag(lower, candidate);
    if (opening < 0) continue;
    const openingEnd = tagEnd(html, opening);
    const close = findClosingTag(lower, candidate, openingEnd + 1);
    if (close > openingEnd) return html.slice(openingEnd + 1, close);
  }
  const entryContent = findDivByClass(html, lower, "entry-content");
  if (entryContent !== undefined) return entryContent;
  return html;
}

function isSuaraContent(html: string, url?: string): boolean {
  const lowerHtml = asciiLower(html);
  const lowerUrl = url ? asciiLower(url) : "";
  return lowerHtml.includes("tb_qnx359") || lowerUrl.includes("suarasejati");
}

function extractSuaraBodyHtml(html: string): string {
  let working = html;

  const cutoffPatterns: RegExp[] = [
    /<div[^>]*class="[^"]*tb_bve9352[^"]*"[^>]*>/i,
    /<div[^>]*class="[^"]*module-post[^"]*tb_w1on855[^"]*"[^>]*>/i,
    /<div[^>]*class="[^"]*pagenav[^"]*"[^>]*>/i,
    /<div[^>]*class="[^"]*builder-posts-wrap[^"]*"[^>]*>/i,
  ];
  let earliest = working.length;
  for (const re of cutoffPatterns) {
    const match = working.match(re);
    if (match?.index !== undefined && match.index < earliest) {
      earliest = match.index;
    }
  }
  if (earliest !== working.length) {
    working = working.slice(0, earliest);
  } else {
    const fancyIdx = working.search(
      /Suara\s+Sejati[\s\S]{0,300}?Lihat\s+Semua/i,
    );
    if (fancyIdx >= 0) working = working.slice(0, fancyIdx);
  }

  const lowerWorking = asciiLower(working);
  const bylineBlock = findDivByClass(working, lowerWorking, "tb_1uj5387");
  const bylineWrap = bylineBlock
    ? findDivByClass(bylineBlock, asciiLower(bylineBlock), "tb_text_wrap")
    : undefined;
  const qnxBlock = findDivByClass(working, lowerWorking, "tb_qnx359");
  const qnxWrap = qnxBlock
    ? findDivByClass(qnxBlock, asciiLower(qnxBlock), "tb_text_wrap")
    : undefined;
  if (qnxWrap) {
    if (bylineWrap) {
      const bylineText = htmlToText(bylineWrap).trim();
      if (bylineText && bylineText.length < 200) {
        return `${bylineWrap}\n${qnxWrap}`;
      }
    }
    return qnxWrap;
  }

  const textWrapIdx = lowerWorking.indexOf("tb_text_wrap");
  if (textWrapIdx >= 0) {
    const after = working.slice(textWrapIdx);
    const pIdx = after.search(/<p[^>]*>/i);
    if (pIdx >= 0) {
      return after.slice(pIdx);
    }
  }
  return working;
}

function extractSuaraTitle(
  html: string,
  _fallback: string,
): string | undefined {
  const titleBlock = findDivByClass(html, asciiLower(html), "tb_qd4q477");
  if (titleBlock) {
    const h3 = /<h3[^>]*>((?:(?!<\/h3>)[\s\S])*)<\/h3>/i.exec(titleBlock);
    if (h3?.[1]) {
      const title = htmlToText(h3[1]);
      if (title) return title;
    }
  }
  const h3Match = /<h3[^>]*>((?:(?!<\/h3>)[\s\S])*)<\/h3>/i.exec(html);
  if (h3Match?.[1]) {
    const title = htmlToText(h3Match[1]);
    if (title && title.length > 4 && !/Suara Sejati/i.test(title)) return title;
  }
  return undefined;
}

function findClosingTag(lower: string, name: string, from: number): number {
  const needle = `</${name}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const pos = lower.indexOf(needle, searchFrom);
    if (pos < 0) return -1;
    if (isTagBoundary(lower[pos + needle.length])) {
      return pos;
    }
    searchFrom = pos + needle.length;
  }
  return -1;
}

/** Convert upstream HTML to plain text without exposing markup or scripts. */
export function htmlToText(value: string): string {
  const lower = asciiLower(value);
  let output = "";
  let skip: string | undefined;
  let index = 0;
  while (index < value.length) {
    if (value.startsWith("<!--", index)) {
      const end = value.indexOf("-->", index + 4);
      index = end < 0 ? value.length : end + 3;
      continue;
    }
    if (value[index] === "<") {
      const end = tagEnd(value, index);
      const info = tagInfo(value.slice(index, end + 1));
      if (skip) {
        if (info.closing && info.name === skip) skip = undefined;
        index = end + 1;
        continue;
      }
      if (!info.closing && SKIP_TAGS.has(info.name) && !info.selfClosing) {
        skip = info.name;
        const closing = findClosingTag(lower, info.name, end + 1);
        index = closing >= 0 ? closing : value.length;
        continue;
      } else if (BLOCK_TAGS.has(info.name)) {
        output += "\n";
      }
      index = end + 1;
      continue;
    }
    const nextTag = value.indexOf("<", index);
    const nextEntity = value.indexOf("&", index);
    const end = Math.min(
      nextTag >= 0 ? nextTag : value.length,
      nextEntity >= 0 ? nextEntity : value.length,
    );
    if (end === index && value[index] === "&") {
      const semicolon = value.indexOf(";", index + 1);
      const tagLimit = nextTag >= 0 ? nextTag : value.length;
      if (
        semicolon > index &&
        semicolon < tagLimit &&
        semicolon - index <= 32
      ) {
        const candidate = value.slice(index, semicolon + 1);
        if (STRICT_ENTITY_RE.test(candidate)) {
          if (!skip) output += decodeEntity(candidate);
          index = semicolon + 1;
          continue;
        }
      }
      if (!skip) output += "&";
      index += 1;
      continue;
    }
    if (!skip) output += value.slice(index, end);
    index = end;
  }
  return output
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\f]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleFrom(html: string): string | undefined {
  const lower = asciiLower(html);
  for (const tag of ["h1", "title"]) {
    const needle = `<${tag}`;
    let searchFrom = 0;
    while (searchFrom < lower.length) {
      const opening = lower.indexOf(needle, searchFrom);
      if (opening < 0) break;
      const after = lower[opening + needle.length];
      if (
        after !== ">" &&
        after !== "/" &&
        after !== " " &&
        after !== "\t" &&
        after !== "\n" &&
        after !== "\r" &&
        after !== "\f"
      ) {
        searchFrom = opening + needle.length;
        continue;
      }
      const openingEnd = tagEnd(html, opening);
      const close = findClosingTag(lower, tag, openingEnd + 1);
      if (close > openingEnd) {
        const title = htmlToText(html.slice(openingEnd + 1, close));
        if (title) return title;
      }
      break;
    }
  }
  return undefined;
}

const MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isAllowedArticleUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      ["tjc.org", "www.tjc.org"].includes(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new Error("article source body exceeds size limit");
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
        throw new Error("article source body exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export function normalizeArticle(
  html: string,
  url: string,
  fetchedAt = new Date().toISOString(),
): OnlineArticle {
  const parsedUrl = new URL(url);
  const container = extractContainer(html);
  const isSuara = isSuaraContent(container, url) || isSuaraContent(html, url);
  const fallbackTitle =
    parsedUrl.pathname.split("/").filter(Boolean).pop() ?? "Artikel";
  const suaraTitle = isSuara
    ? (extractSuaraTitle(container, fallbackTitle) ??
      extractSuaraTitle(html, fallbackTitle))
    : undefined;
  const bodySource = isSuara
    ? extractSuaraBodyHtml(container) || extractSuaraBodyHtml(html)
    : container;
  const body = htmlToText(bodySource).slice(0, 200_000);
  if (!body) throw new Error("article body is empty");
  return OnlineArticleSchema.parse({
    id: parsedUrl.pathname.replace(/^\/+|\/+$/g, "") || parsedUrl.hostname,
    title:
      suaraTitle ?? titleFrom(container) ?? titleFrom(html) ?? fallbackTitle,
    body,
    url: parsedUrl.toString(),
    source: "tjc.org",
    fetchedAt,
  });
}

export async function fetchArticle(
  url: string,
  signal?: AbortSignal,
): Promise<OnlineArticle> {
  if (!isAllowedArticleUrl(url))
    throw new Error("article source is not allowlisted");
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
    : AbortSignal.timeout(8000);
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(currentUrl, {
      headers: { accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
      signal: requestSignal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hop === MAX_REDIRECTS)
        throw new Error("article source redirect limit exceeded");
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isAllowedArticleUrl(nextUrl))
        throw new Error("article source redirected outside the allowlist");
      currentUrl = nextUrl;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`article source returned ${response.status}`);
    }
    if (response.url && !isAllowedArticleUrl(response.url)) {
      await response.body?.cancel();
      throw new Error("article source redirected outside the allowlist");
    }
    const html = await readBoundedText(response, MAX_ARTICLE_BYTES);
    return normalizeArticle(html, currentUrl);
  }
  throw new Error("article source redirect limit exceeded");
}
