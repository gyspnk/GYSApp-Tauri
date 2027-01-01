import { parseCatalog, parseHymnMetadata } from "./kidung-shared.js";

export function createHymnPayloadLoader<T>(
  url: string,
  parse: (value: unknown) => T,
): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= fetch(url, { cache: "force-cache" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Offline hymn payload unavailable");
        return parse(await response.json());
      })
      .catch((error) => {
        pending = undefined;
        throw error;
      });
    return pending;
  };
}

// Core content is pinned to a release; installed collections are read afresh.
const loadHymns = createHymnPayloadLoader(
  `${import.meta.env.BASE_URL}offline/hymn-catalog.json`,
  parseCatalog,
);
let cachedHymns: Awaited<ReturnType<typeof loadHymns>> | undefined;
export const getCachedCoreHymns = () => cachedHymns;
export const loadCoreHymns = () =>
  loadHymns().then((items) => (cachedHymns = items));
const loadMetadata = createHymnPayloadLoader(
  `${import.meta.env.BASE_URL}offline/hymn-metadata.json`,
  parseHymnMetadata,
);

let cachedMetadata: Awaited<ReturnType<typeof loadMetadata>> | undefined;
export const getCachedCoreHymnMetadata = () => cachedMetadata;
export const loadCoreHymnMetadata = () =>
  loadMetadata().then((items) => (cachedMetadata = items));
