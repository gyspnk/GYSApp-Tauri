import type {
  LiteratureCatalog,
  LiteratureCategory,
  LiteratureItem,
  SauhPost,
  SuaraSejatiFeed,
  SuaraSejatiPost,
} from "@gys/contracts";

const ISO_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const LITERATURE_CATEGORIES = new Set<LiteratureCategory>([
  "kesaksian",
  "warta",
  "panduan",
  "renungan",
  "pelita-kecil",
  "pujian",
  "buku",
]);

const LITERATURE_FORMATS = new Set(["article", "issue", "pdf"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isIsoDateTimeOffset(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_OFFSET_RE.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

export function parseSauhPost(value: unknown): SauhPost | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.body) ||
    !isHttpUrl(item.url) ||
    !isIsoDateTimeOffset(item.updatedAt) ||
    item.source !== "tjc.org"
  ) {
    return undefined;
  }
  if (item.reference !== undefined && !isNonEmptyString(item.reference)) {
    return undefined;
  }
  if (item.verse !== undefined && !isNonEmptyString(item.verse)) {
    return undefined;
  }
  if (item.imageUrl !== undefined && !isHttpUrl(item.imageUrl)) {
    return undefined;
  }
  if (item.imageSrcSet !== undefined && !isNonEmptyString(item.imageSrcSet)) {
    return undefined;
  }
  return {
    id: item.id,
    title: item.title,
    ...(item.reference !== undefined ? { reference: item.reference } : {}),
    ...(item.verse !== undefined ? { verse: item.verse } : {}),
    body: item.body,
    url: item.url,
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    ...(item.imageSrcSet !== undefined
      ? { imageSrcSet: item.imageSrcSet }
      : {}),
    updatedAt: item.updatedAt,
    source: "tjc.org",
  };
}

export function parseSuaraSejatiPost(
  value: unknown,
): SuaraSejatiPost | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.excerpt) ||
    !isHttpUrl(item.url) ||
    !isIsoDateTimeOffset(item.publishedAt) ||
    item.source !== "tjc.org"
  ) {
    return undefined;
  }
  if (item.imageUrl !== undefined && !isHttpUrl(item.imageUrl)) {
    return undefined;
  }
  return {
    id: item.id,
    title: item.title,
    excerpt: item.excerpt,
    url: item.url,
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    publishedAt: item.publishedAt,
    source: "tjc.org",
  };
}

export function parseSuaraSejatiFeed(
  value: unknown,
): SuaraSejatiFeed | undefined {
  if (!value || typeof value !== "object") return undefined;
  const feed = value as Record<string, unknown>;
  if (
    feed.source !== "tjc.org" ||
    !isIsoDateTimeOffset(feed.generatedAt) ||
    !Array.isArray(feed.items)
  ) {
    return undefined;
  }
  const items: SuaraSejatiPost[] = [];
  for (const raw of feed.items) {
    const parsed = parseSuaraSejatiPost(raw);
    if (!parsed) return undefined;
    items.push(parsed);
  }
  return {
    source: "tjc.org",
    generatedAt: feed.generatedAt,
    items,
  };
}

export function parseLiteratureItem(
  value: unknown,
): LiteratureItem | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    typeof item.category !== "string" ||
    !LITERATURE_CATEGORIES.has(item.category as LiteratureCategory) ||
    !isNonEmptyString(item.title) ||
    !isHttpUrl(item.url) ||
    !isIsoDateTimeOffset(item.updatedAt) ||
    item.source !== "tjc.org"
  ) {
    return undefined;
  }
  if (item.description !== undefined && typeof item.description !== "string") {
    return undefined;
  }
  if (item.imageUrl !== undefined && !isHttpUrl(item.imageUrl)) {
    return undefined;
  }
  if (
    item.format !== undefined &&
    (typeof item.format !== "string" || !LITERATURE_FORMATS.has(item.format))
  ) {
    return undefined;
  }
  if (
    item.publishedAt !== undefined &&
    !isIsoDateTimeOffset(item.publishedAt)
  ) {
    return undefined;
  }
  return {
    id: item.id,
    category: item.category as LiteratureCategory,
    title: item.title,
    description: item.description ?? "",
    url: item.url,
    ...(item.imageUrl !== undefined ? { imageUrl: item.imageUrl } : {}),
    format: (item.format ?? "article") as LiteratureItem["format"],
    ...(item.publishedAt !== undefined
      ? { publishedAt: item.publishedAt }
      : {}),
    updatedAt: item.updatedAt,
    source: "tjc.org",
  };
}

export function parseLiteratureCatalog(value: unknown): LiteratureCatalog {
  if (!value || typeof value !== "object") {
    throw new Error("Invalid literature catalog");
  }
  const catalog = value as Record<string, unknown>;
  if (
    catalog.source !== "tjc.org" ||
    !isIsoDateTimeOffset(catalog.generatedAt) ||
    !Array.isArray(catalog.items)
  ) {
    throw new Error("Invalid literature catalog");
  }
  const items: LiteratureItem[] = [];
  for (const raw of catalog.items) {
    const parsed = parseLiteratureItem(raw);
    if (!parsed) throw new Error("Invalid literature catalog item");
    items.push(parsed);
  }
  return {
    source: "tjc.org",
    generatedAt: catalog.generatedAt,
    items,
  };
}
