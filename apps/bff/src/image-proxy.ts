const ALLOWED_IMAGE_HOSTS = new Set([
  "tjc.org",
  "www.tjc.org",
  "tjcorguploads.s3.amazonaws.com",
]);
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isAllowedImageUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      ALLOWED_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** Limit failed image connections while leaving a successful streaming body intact. */
export async function fetchOfficialImage(
  url: URL,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Response | undefined> {
  if (!isAllowedImageUrl(url.href)) return undefined;
  const candidates = [url.href];
  if (
    ["tjc.org", "www.tjc.org"].includes(url.hostname.toLowerCase()) &&
    url.pathname.includes("wp-content/uploads/")
  ) {
    candidates.push(
      `https://tjcorguploads.s3.amazonaws.com/tjcorg${url.pathname.replace(/^\/id/, "")}`,
      `https://tjcorguploads.s3.amazonaws.com${url.pathname.replace(/^\/id/, "")}`,
    );
  } else if (url.hostname.toLowerCase() === "tjcorguploads.s3.amazonaws.com") {
    candidates.push(
      `https://tjc.org/id${url.pathname.replace(/^\/tjcorg/, "")}`,
    );
  }
  const budget = new AbortController();
  const deadline = setTimeout(
    () => budget.abort(new Error("Image source deadline exceeded")),
    8_000,
  );
  try {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      if (budget.signal.aborted) return undefined;
      const connection = new AbortController();
      const timer = setTimeout(
        () => connection.abort(new Error("Image connection timed out")),
        3_000,
      );
      try {
        let currentUrl = candidate;
        let response: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
          if (!isAllowedImageUrl(currentUrl)) break;
          const next = await fetcher(currentUrl, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              Accept:
                "image/avif,image/webp,image/apng,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.5",
              Referer: "https://tjc.org/",
            },
            redirect: "manual",
            signal: AbortSignal.any([signal, budget.signal, connection.signal]),
          });
          if (next.status >= 300 && next.status < 400) {
            await next.body?.cancel();
            const location = next.headers.get("location");
            if (!location || hop === MAX_REDIRECTS) break;
            const resolved = new URL(location, currentUrl).toString();
            if (!isAllowedImageUrl(resolved)) break;
            currentUrl = resolved;
            continue;
          }
          response = next;
          break;
        }
        if (!response) continue;
        if (response.url && !isAllowedImageUrl(response.url)) {
          await response.body?.cancel();
          continue;
        }
        const type = response.headers.get("content-type") ?? "";
        const contentLength = Number(response.headers.get("content-length"));
        const isRaster =
          !type ||
          (/^image\//i.test(type) && !/^image\/svg\+xml\b/i.test(type)) ||
          /^application\/octet-stream\b/i.test(type);
        const withinLimit =
          !Number.isFinite(contentLength) || contentLength <= MAX_IMAGE_BYTES;
        if (response.ok && response.body && isRaster && withinLimit)
          return response;
        await response.body?.cancel();
      } catch {
        signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
      }
    }
    return undefined;
  } finally {
    clearTimeout(deadline);
  }
}
