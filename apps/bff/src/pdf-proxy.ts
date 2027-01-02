const ALLOWED_PDF_HOSTS = new Set([
  "tjc.org",
  "www.tjc.org",
  "tjcorguploads.s3.amazonaws.com",
]);
const MAX_REDIRECTS = 3;

function isAllowedPdfUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      !ALLOWED_PDF_HOSTS.has(host) ||
      !parsed.pathname.toLowerCase().endsWith(".pdf")
    ) {
      return false;
    }
    if (host === "tjcorguploads.s3.amazonaws.com") {
      return (
        parsed.pathname.startsWith("/tjcorg/wp-content/uploads/") ||
        parsed.pathname.startsWith("/wp-content/uploads/")
      );
    }
    return true;
  } catch {
    return false;
  }
}

/** Stream public PDFs: bound connection waits, never time out a large body. */
export async function fetchOfficialPdf(
  url: URL,
  range: string | undefined,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<Response | undefined> {
  if (!isAllowedPdfUrl(url.href)) return undefined;
  const candidates = [url.href];
  if (
    ["tjc.org", "www.tjc.org"].includes(url.hostname.toLowerCase()) &&
    url.pathname.includes("wp-content/uploads/")
  ) {
    candidates.unshift(
      `https://tjcorguploads.s3.amazonaws.com/tjcorg${url.pathname.replace(/^\/id/, "")}`,
    );
    // Retain older uploads stored at the bucket root as the final fallback.
    candidates.push(
      `https://tjcorguploads.s3.amazonaws.com${url.pathname.replace(/^\/id/, "")}`,
    );
  } else if (url.hostname.toLowerCase() === "tjcorguploads.s3.amazonaws.com") {
    candidates.push(
      `https://tjc.org/id${url.pathname.replace(/^\/tjcorg/, "")}`,
    );
  }
  const uniqueCandidates = [...new Set(candidates)];
  for (const candidate of uniqueCandidates) {
    signal.throwIfAborted();
    const connection = new AbortController();
    const timer = setTimeout(
      () => connection.abort(new Error("PDF connection timed out")),
      8_000,
    );
    try {
      let currentUrl = candidate;
      let response: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        if (!isAllowedPdfUrl(currentUrl)) break;
        const next = await fetcher(currentUrl, {
          headers: { accept: "application/pdf", ...(range ? { range } : {}) },
          redirect: "manual",
          signal: AbortSignal.any([signal, connection.signal]),
        });
        if (next.status >= 300 && next.status < 400) {
          await next.body?.cancel();
          const location = next.headers.get("location");
          if (!location || hop === MAX_REDIRECTS) break;
          const resolved = new URL(location, currentUrl).toString();
          if (!isAllowedPdfUrl(resolved)) break;
          currentUrl = resolved;
          continue;
        }
        response = next;
        break;
      }
      if (!response) continue;
      if (response.url && !isAllowedPdfUrl(response.url)) {
        await response.body?.cancel();
        continue;
      }
      const contentType = response.headers.get("content-type") ?? "";
      const validType =
        !contentType ||
        /^(?:application\/pdf|application\/octet-stream)\b/i.test(contentType);
      if (response.ok && validType) return response;
      await response.body?.cancel();
    } catch {
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}
