import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchArticle, htmlToText, normalizeArticle } from "./article.js";

afterEach(() => vi.unstubAllGlobals());

describe("internal article normalizer", () => {
  it("keeps block structure, decodes entities, and drops executable content", () => {
    const text = htmlToText(
      '<article><h1>Kasih &amp; iman</h1><p>Baris pertama<br>baris kedua.</p><script>alert("x")</script><p>&#x2019;Aman&#8217;</p></article>',
    );
    expect(text).toBe("Kasih & iman\nBaris pertama\nbaris kedua.\n’Aman’");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("<p>");
    expect(htmlToText("Akhir &amp;")).toBe("Akhir &");
  });

  it("handles bare ampersands, trailing ampersands, and overlong entity-like spans without looping", () => {
    expect(htmlToText("<p>A & B &amp C &</p>")).toBe("A & B &amp C &");
    const longSpan = `&${"a".repeat(40)};tail`;
    expect(htmlToText(`<p>${longSpan}</p>`)).toBe(longSpan);
  });

  it("matches skip closing tags only on delimiter boundaries", () => {
    const text = htmlToText(
      "<script>evil()</scriptx>stillHidden()</script><p>Visible</p>",
    );
    expect(text).toBe("Visible");
  });

  it("prefers the article container and returns a validated document", () => {
    const document = normalizeArticle(
      "<nav>Menu</nav><article><h1>Judul resmi</h1><p>Isi yang dibaca.</p></article><footer>Footer</footer>",
      "https://tjc.org/id/kesaksian/judul/",
    );
    expect(document).toMatchObject({
      id: "id/kesaksian/judul",
      title: "Judul resmi",
      body: "Judul resmi\nIsi yang dibaca.",
      source: "tjc.org",
    });
  });

  it("rejects redirects outside the allowlist", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/article" },
          }),
      ),
    );
    await expect(
      fetchArticle("https://tjc.org/id/kesaksian/judul/"),
    ).rejects.toThrow("allowlist");
  });
});
