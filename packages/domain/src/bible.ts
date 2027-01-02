export type BibleVerse = {
  id: string;
  book: string;
  bookOrder: number;
  chapter: number;
  verse: number;
  text: string;
};
export type BibleReference = { book: string; chapter: number; verse?: number };
export type BiblePericope = {
  id: string;
  title: string;
  start: BibleReference;
  end: BibleReference;
};

export type BibleRepositoryOptions = {
  pericopes?: readonly BiblePericope[];
  references?: Readonly<Record<string, readonly BibleReference[]>>;
  /** Numeric TB book id → display name, so natural book-name queries match. */
  bookNames?: Readonly<Record<string, string>>;
};

export type BibleSearchOptions = {
  book?: string;
  /** Restrict to these numeric book ids (multi-select scope). */
  books?: readonly string[];
  /** TB canon split: bookOrder <= 39 is the Old Testament. */
  testament?: "old" | "new";
  exactPhrase?: boolean;
  wholeWord?: boolean;
};

const SKIPPED_HTML_TAGS = new Set(["script", "style", "svg", "template", "f"]);

/** TB has 39 Old Testament books; bookOrder 40+ is the New Testament. */
export const OLD_TESTAMENT_BOOKS = 39;

const NAMED_BIBLE_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  nbsp: " ",
  quot: '"',
  lt: "<",
  gt: ">",
};

const STRICT_BIBLE_ENTITY_RE =
  /^&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,31}));$/i;

function decodeBibleEntity(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi,
    (whole, decimal: string, hexadecimal: string, name: string) => {
      const codePoint = decimal
        ? Number(decimal)
        : hexadecimal
          ? Number.parseInt(hexadecimal, 16)
          : undefined;
      if (
        codePoint !== undefined &&
        Number.isInteger(codePoint) &&
        codePoint >= 0 &&
        codePoint <= 0x10ffff
      )
        return String.fromCodePoint(codePoint);
      return name ? (NAMED_BIBLE_ENTITIES[asciiLower(name)] ?? whole) : whole;
    },
  );
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]+/g, (segment) => segment.toLowerCase());
}

function findBibleClosingTag(
  lower: string,
  name: string,
  from: number,
): number {
  const needle = `</${name}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const pos = lower.indexOf(needle, searchFrom);
    if (pos < 0) return -1;
    const after = lower[pos + needle.length];
    if (
      after === ">" ||
      after === "/" ||
      after === " " ||
      after === "\t" ||
      after === "\n" ||
      after === "\r" ||
      after === "\f"
    ) {
      return pos;
    }
    searchFrom = pos + needle.length;
  }
  return -1;
}

function removeBibleMarkup(value: string): string {
  if (!value.includes("<") && !value.includes("&")) return value;
  const lower = asciiLower(value);
  let output = "";
  let skip: string | undefined;
  let index = 0;
  while (index < value.length) {
    if (value[index] === "<") {
      let end = index + 1;
      let quote = "";
      for (; end < value.length; end += 1) {
        const character = value[end];
        if (quote) {
          if (character === quote) quote = "";
        } else if (character === '"' || character === "'") quote = character;
        else if (character === ">") break;
      }
      const tag = value.slice(index + 1, end).trim();
      const closing = tag.startsWith("/");
      const selfClosing = /\/\s*$/.test(tag);
      const name = asciiLower(
        tag.replace(/^\//, "").split(/\s|\//, 1)[0] ?? "",
      );
      if (skip) {
        if (closing && name === skip) skip = undefined;
      } else if (
        name &&
        !closing &&
        !selfClosing &&
        SKIPPED_HTML_TAGS.has(name)
      ) {
        skip = name;
        const closingTag = findBibleClosingTag(lower, name, end + 1);
        index = closingTag >= 0 ? closingTag : value.length;
        continue;
      } else if (name === "br" || name === "p") {
        output += "\n";
      }
      index = Math.min(value.length, end + 1);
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
        if (STRICT_BIBLE_ENTITY_RE.test(candidate)) {
          if (!skip) output += decodeBibleEntity(candidate);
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
  return output;
}

/** Remove markup tokens used by the source TB reader pack safely. */
export function sanitizeBibleText(value: string): string {
  if (!value.includes("<") && !value.includes("&")) {
    return value.replace(/\s+/g, " ").trim();
  }
  return removeBibleMarkup(value).replace(/\s+/g, " ").trim();
}

function normalizeSearchText(value: string): string {
  return sanitizeBibleText(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "");
}

function parseSearchQuery(value: string): {
  terms: string[];
  phrases: string[];
} {
  const phrases = [...value.matchAll(/"([^"]+)"/g)]
    .map((match) => normalizeSearchText(match[1] ?? ""))
    .filter(Boolean);
  const unquoted = value.replace(/"[^"]*"/g, " ").replace(/"/g, " ");
  const terms = normalizeSearchText(unquoted).split(/\s+/).filter(Boolean);
  return { terms, phrases };
}

function parseTypedReference(
  value: string,
): { book?: string; chapter: number; verse: number } | undefined {
  const match = /^(?:(.+?)\s+)?(\d+):(\d+)$/u.exec(
    normalizeSearchText(value.trim()),
  );
  if (!match) return undefined;
  const chapter = Number(match[2]);
  const verse = Number(match[3]);
  if (!Number.isSafeInteger(chapter) || !Number.isSafeInteger(verse))
    return undefined;
  return { ...(match[1] ? { book: match[1] } : {}), chapter, verse };
}

export class BibleRepository {
  private readonly pack: readonly BibleVerse[];
  private readonly byId = new Map<string, BibleVerse>();
  private readonly byBook = new Map<string, BibleVerse[]>();
  private readonly byChapter = new Map<string, BibleVerse[]>();
  private readonly byNormalizedBook = new Map<string, string[]>();
  private readonly normalizedText = new Map<string, string>();
  private readonly bookmarksSet = new Set<string>();
  private readonly notesById = new Map<string, string>();
  private readonly highlightsById = new Map<string, string>();
  private readonly pericopeById = new Map<string, BiblePericope>();
  private readonly referencesById: Readonly<
    Record<string, readonly BibleReference[]>
  >;
  private readonly bookNames: Readonly<Record<string, string>>;
  private readonly normalizedBookNames = new Map<string, string>();
  private readonly readingHistory: BibleReference[] = [];
  private cachedBooks:
    { book: string; bookOrder: number; chapters: number[] }[] | undefined;
  private last: BibleReference | undefined;

  public constructor(
    verses: readonly BibleVerse[],
    options: BibleRepositoryOptions = {},
  ) {
    this.pack = [...verses].sort(
      (left, right) =>
        left.bookOrder - right.bookOrder ||
        left.chapter - right.chapter ||
        left.verse - right.verse,
    );
    this.referencesById = options.references ?? {};
    this.bookNames = options.bookNames ?? {};
    const bookAliasSets = new Map<string, Set<string>>();
    for (const verse of this.pack) {
      this.byId.set(verse.id, verse);
      let bookList = this.byBook.get(verse.book);
      if (!bookList) {
        bookList = [];
        this.byBook.set(verse.book, bookList);
        const idNorm = normalizeSearchText(verse.book);
        const nameNorm = normalizeSearchText(
          this.bookNames[verse.book] ?? verse.book,
        );
        this.normalizedBookNames.set(verse.book, nameNorm);
        for (const alias of [idNorm, nameNorm]) {
          if (!alias) continue;
          const set = bookAliasSets.get(alias) ?? new Set<string>();
          set.add(verse.book);
          bookAliasSets.set(alias, set);
        }
      }
      bookList.push(verse);
      const key = `${verse.book}:${verse.chapter}`;
      let chapter = this.byChapter.get(key);
      if (!chapter) {
        chapter = [];
        this.byChapter.set(key, chapter);
      }
      chapter.push(verse);
    }
    for (const [alias, books] of bookAliasSets) {
      this.byNormalizedBook.set(alias, [...books]);
    }
    for (const pericope of options.pericopes ?? []) {
      this.pericopeById.set(pericope.id, pericope);
    }
  }

  public books(): { book: string; bookOrder: number; chapters: number[] }[] {
    if (!this.cachedBooks) {
      const byBook = new Map<
        string,
        { bookOrder: number; chapters: Set<number> }
      >();
      for (const verse of this.pack) {
        const current = byBook.get(verse.book) ?? {
          bookOrder: verse.bookOrder,
          chapters: new Set<number>(),
        };
        current.chapters.add(verse.chapter);
        byBook.set(verse.book, current);
      }
      this.cachedBooks = [...byBook.entries()]
        .map(([book, value]) => ({
          book,
          bookOrder: value.bookOrder,
          chapters: [...value.chapters].sort((left, right) => left - right),
        }))
        .sort((left, right) => left.bookOrder - right.bookOrder);
    }
    return this.cachedBooks.map((entry) => ({
      ...entry,
      chapters: [...entry.chapters],
    }));
  }

  public async getVerse(id: string): Promise<BibleVerse | undefined> {
    return this.byId.get(id);
  }

  public async getChapter(
    book: string,
    chapter: number,
  ): Promise<BibleVerse[]> {
    return [...(this.byChapter.get(`${book}:${chapter}`) ?? [])];
  }

  public async search(
    query: string,
    options: BibleSearchOptions | string = {},
  ): Promise<BibleVerse[]> {
    const normalized = normalizeSearchText(query.trim());
    if (!normalized) return [];
    const searchOptions: BibleSearchOptions =
      typeof options === "string" ? { book: options } : options;
    const { terms, phrases } = parseSearchQuery(query);
    if (!terms.length && !phrases.length) return [];
    const typedReference =
      phrases.length === 0 ? parseTypedReference(query) : undefined;
    const allowedBooks = searchOptions.books?.length
      ? new Set(searchOptions.books)
      : undefined;
    const passesSearchOptions = (verse: BibleVerse) => {
      if (searchOptions.book && verse.book !== searchOptions.book) return false;
      if (allowedBooks && !allowedBooks.has(verse.book)) return false;
      if (
        searchOptions.testament === "old" &&
        verse.bookOrder > OLD_TESTAMENT_BOOKS
      )
        return false;
      if (
        searchOptions.testament === "new" &&
        verse.bookOrder <= OLD_TESTAMENT_BOOKS
      )
        return false;
      return true;
    };
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    if (typedReference) {
      if (typedReference.book) {
        const needle = typedReference.book.replace(/\.+$/, "");
        let matchedBooks = this.byNormalizedBook.get(needle) ?? [];
        if (!matchedBooks.length && needle.length >= 2) {
          const prefixMatches = new Set<string>();
          for (const [alias, books] of this.byNormalizedBook) {
            if (alias.startsWith(needle)) {
              for (const bookId of books) prefixMatches.add(bookId);
            }
          }
          matchedBooks = [...prefixMatches];
        }
        const out: BibleVerse[] = [];
        for (const bookId of matchedBooks) {
          const chapter = this.byChapter.get(
            `${bookId}:${typedReference.chapter}`,
          );
          if (!chapter) continue;
          for (const verse of chapter) {
            if (
              verse.verse === typedReference.verse &&
              passesSearchOptions(verse)
            ) {
              out.push(verse);
            }
          }
        }
        if (out.length) return out;
      } else {
        const out = this.pack.filter(
          (verse) =>
            verse.chapter === typedReference.chapter &&
            verse.verse === typedReference.verse &&
            passesSearchOptions(verse),
        );
        if (out.length) return out;
      }
    }
    let candidates: readonly BibleVerse[] = this.pack;
    if (searchOptions.book) {
      candidates = this.byBook.get(searchOptions.book) ?? [];
    } else if (allowedBooks && allowedBooks.size <= 10) {
      const collected: BibleVerse[] = [];
      for (const bookId of allowedBooks) {
        const list = this.byBook.get(bookId);
        if (list) collected.push(...list);
      }
      collected.sort(
        (left, right) =>
          left.bookOrder - right.bookOrder ||
          left.chapter - right.chapter ||
          left.verse - right.verse,
      );
      candidates = collected;
    }
    const wholeWordTargets =
      searchOptions.exactPhrase && phrases.length === 0
        ? [normalized]
        : [...terms, ...phrases];
    const wholeWordRegexes = searchOptions.wholeWord
      ? wholeWordTargets.map(
          (target) =>
            new RegExp(
              `(?:^|[^\\p{L}\\p{N}])${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}])`,
              "u",
            ),
        )
      : [];
    const rankingTerms = [...terms, ...phrases];
    const hasDigitTerm = rankingTerms.some((term) => /\d/.test(term));
    const exactSinglePhrase = searchOptions.exactPhrase && phrases.length === 0;
    const tier0: BibleVerse[] = [];
    const tier1: BibleVerse[] = [];
    const tier2: BibleVerse[] = [];
    for (const verse of candidates) {
      if (!passesSearchOptions(verse)) continue;
      let searchable = this.normalizedText.get(verse.id);
      if (searchable === undefined) {
        const bookName = this.bookNames[verse.book];
        searchable = normalizeSearchText(
          `${bookName ?? verse.book} ${verse.book} ${verse.chapter}:${verse.verse} ${verse.text}`,
        );
        this.normalizedText.set(verse.id, searchable);
      }
      if (exactSinglePhrase) {
        if (!searchable.includes(normalized)) continue;
      } else {
        if (phrases.some((phrase) => !searchable.includes(phrase))) continue;
        if (terms.some((term) => !searchable.includes(term))) continue;
      }
      if (searchOptions.wholeWord) {
        if (!wholeWordRegexes.every((regex) => regex.test(searchable)))
          continue;
      }
      const tier = this.searchTier(verse, rankingTerms, hasDigitTerm);
      if (tier === 0) tier0.push(verse);
      else if (tier === 1) tier1.push(verse);
      else tier2.push(verse);
    }
    return [...tier0, ...tier1, ...tier2];
  }

  private searchTier(
    verse: BibleVerse,
    terms: readonly string[],
    hasDigitTerm: boolean,
  ): number {
    const name = this.normalizedBookNames.get(verse.book) ?? "";
    if (terms.some((term) => name.includes(term))) return 0;
    if (!hasDigitTerm) return 2;
    const chapter = String(verse.chapter);
    const verseNum = String(verse.verse);
    const reference = `${chapter}:${verseNum}`;
    if (
      terms.some(
        (term) => term === reference || term === chapter || term === verseNum,
      )
    )
      return 1;
    return 2;
  }

  public async setLastReading(reference: BibleReference): Promise<void> {
    this.last = { ...reference };
    this.readingHistory.unshift({ ...reference });
    if (this.readingHistory.length > 30) this.readingHistory.pop();
  }

  public lastReading(): BibleReference | undefined {
    return this.last ? { ...this.last } : undefined;
  }

  public async setBookmark(id: string, selected: boolean): Promise<void> {
    if (selected) this.bookmarksSet.add(id);
    else this.bookmarksSet.delete(id);
  }

  public isBookmarked(id: string): boolean {
    return this.bookmarksSet.has(id);
  }

  public async setNote(id: string, note: string): Promise<void> {
    if (note.trim()) this.notesById.set(id, note.trim());
    else this.notesById.delete(id);
  }

  public note(id: string): string | undefined {
    return this.notesById.get(id);
  }

  public async setHighlight(
    id: string,
    color: string | undefined,
  ): Promise<void> {
    if (color) this.highlightsById.set(id, color);
    else this.highlightsById.delete(id);
  }

  public highlight(id: string): string | undefined {
    return this.highlightsById.get(id);
  }

  public history(): BibleReference[] {
    return this.readingHistory.map((reference) => ({ ...reference }));
  }

  public async getPericope(id: string): Promise<BiblePericope | undefined> {
    return this.pericopeById.get(id);
  }

  public references(id: string): BibleReference[] {
    return (this.referencesById[id] ?? []).map((reference) => ({
      ...reference,
    }));
  }
}
