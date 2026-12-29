/** The publisher mirrors featured images on an official S3 bucket. */
const TJC_HOSTS = ["tjc.org", "www.tjc.org"];
const TJC_IMAGE_HOSTS = [...TJC_HOSTS, "tjcorguploads.s3.amazonaws.com"];
export type FeaturedMedia = {
  source_url?: unknown;
  media_details?: {
    sizes?: Record<
      string,
      { source_url?: unknown; width?: unknown } | undefined
    >;
  };
};

function publisherUrl(
  value: unknown,
  hosts: readonly string[],
): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      hosts.includes(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export function isTjcUrl(value: unknown): value is string {
  return publisherUrl(value, TJC_HOSTS);
}

export function isTjcImageUrl(value: unknown): value is string {
  return publisherUrl(value, TJC_IMAGE_HOSTS);
}

export function featuredImageUrl(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const media = value as FeaturedMedia;
  const sizes = media.media_details?.sizes;
  return [
    media.source_url,
    sizes?.medium_large?.source_url,
    sizes?.medium?.source_url,
    sizes?.thumbnail?.source_url,
  ].find(isTjcImageUrl);
}

/** Suara uses small list thumbnails, while the Sauh hero prefers the original. */
export function featuredThumbnailUrl(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const media = value as FeaturedMedia;
  const sizes = media.media_details?.sizes;
  return [
    sizes?.medium?.source_url,
    sizes?.thumbnail?.source_url,
    sizes?.medium_large?.source_url,
    media.source_url,
  ].find(isTjcImageUrl);
}

/** Share the same responsive image candidates across direct and proxied feeds. */
export function featuredImageSrcSet(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const sizes = (value as FeaturedMedia).media_details?.sizes;
  if (!sizes) return undefined;
  const byWidth = new Map<number, string>();
  for (const size of Object.values(sizes)) {
    if (!size || typeof size !== "object") continue;
    const url = size.source_url;
    const width = Number(size.width);
    if (
      typeof url !== "string" ||
      !Number.isFinite(width) ||
      width <= 0 ||
      !isTjcImageUrl(url) ||
      byWidth.has(width)
    )
      continue;
    byWidth.set(width, url);
  }
  if (byWidth.size < 2) return undefined;
  return [...byWidth.entries()]
    .sort(([left], [right]) => left - right)
    .map(([width, url]) => `${url} ${width}w`)
    .join(", ");
}
