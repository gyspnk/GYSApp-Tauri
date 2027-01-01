import { expect, test } from "@playwright/test";

test.use({ hasTouch: true });

for (const theme of ["light", "dark", "amoled"]) {
  test(`reader accent follows the selected theme at runtime (${theme})`, async ({
    page,
  }) => {
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
    await expect(page.locator(".hymn-detail-page")).toBeVisible({
      timeout: 15_000,
    });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.setProperty("--accent", "#307040");
    }, theme);
    const colors = await page.evaluate((theme) => {
      const reader = document.querySelector(".hymn-detail-page")!;
      const probe = document.createElement("span");
      reader.append(probe);
      probe.style.color = "var(--kidung-accent)";
      const actual = getComputedStyle(probe).color;
      probe.style.color =
        theme === "light"
          ? "var(--accent)"
          : "color-mix(in srgb, var(--accent) 80%, #ffffff)";
      const expected = getComputedStyle(probe).color;
      // The compact reader toolbar paints its mode toggle with --navy (AA on
      // the soft-blue field), not --ink; the token still follows the theme.
      probe.style.color = "var(--navy)";
      const expectedActive = getComputedStyle(probe).color;
      const active = getComputedStyle(
        reader.querySelector(".hymn-partitur-toggle")!,
      ).color;
      probe.remove();
      return { actual, expected, active, expectedActive };
    }, theme);
    expect(colors.actual).toBe(colors.expected);
    await expect(page.locator(".hymn-partitur-toggle")).toHaveCSS(
      "color",
      colors.expectedActive,
    );
  });
}

test("catalog rows and navigation stay flat when hovered", async ({ page }) => {
  await page.goto("/GYSApp-Tauri/kidung");
  const row = page.locator(".pujian-item").first();
  await expect(row).toBeVisible();
  const before = (await row.boundingBox())!;
  await row.hover();
  await expect(row).toHaveCSS("box-shadow", "none");
  await expect(row).toHaveCSS("transform", "none");
  // Fractional layout (a chip's line box is 44.004 px, not 44) makes exact
  // float equality fail on a sub-pixel wobble; the contract is that hovering
  // does not move the row, not that the float is byte-identical. Half a pixel
  // is below anything a reader can see and still catches a real shift.
  const after = (await row.boundingBox())!;
  // Hover may not move or resize the row. A pixel of fractional line layout is
  // invisible to a reader and still far below a real shift.
  expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
  const link = page.locator(".kidung-local-nav a").first();
  await link.hover();
  await expect(link).toHaveCSS("transform", "none");
});

for (const locale of ["id", "en", "zh"] as const) {
  test(`PDF chrome has localized touch navigation and scoped enhancements (${locale})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.addInitScript((locale) => {
      localStorage.setItem(
        "gys-shell-settings-v1",
        JSON.stringify({ version: 1, locale, theme: "light" }),
      );
    }, locale);
    await page.route("https://raw.githubusercontent.com/**", (route) =>
      route.abort(),
    );
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=pdf");
    await expect(
      page.locator("canvas[data-pdf-rendered='true']").first(),
    ).toBeVisible({ timeout: 20000 });
    const labels = {
      id: {
        previous: "Pujian sebelumnya",
        next: "Pujian berikutnya",
        navigation: "Navigasi viewer Kidung",
        music: "Opsi musik",
        reader: "Pengaturan baca",
        spacing: "Teks & jarak",
      },
      en: {
        previous: "Previous hymn",
        next: "Next hymn",
        navigation: "Hymn viewer navigation",
        music: "Music options",
        reader: "Reader settings",
        spacing: "Text & spacing",
      },
      zh: {
        previous: "上一首",
        next: "下一首",
        navigation: "诗歌查看器导航",
        music: "音乐选项",
        reader: "阅读设置",
        spacing: "文字与间距",
      },
    }[locale];
    const chrome = page.locator(".hymn-pdf-viewer-chrome");
    await expect(chrome).toHaveAttribute("aria-label", labels.navigation);
    await expect(chrome.locator(".pdf-music-menu > summary")).toHaveAttribute(
      "aria-label",
      labels.music,
    );
    for (const name of [labels.previous, labels.next]) {
      const button = page
        .locator(".pdf-reader-hymn")
        .getByRole("button", { name, exact: true });
      await expect(button).toBeVisible();
      const bounds = await button.boundingBox();
      expect(bounds!.width).toBeGreaterThanOrEqual(44);
      expect(bounds!.height).toBeGreaterThanOrEqual(44);
    }
    await expect(page.locator(".pdf-reader-hymn")).toHaveAttribute(
      "data-direct-manipulation-ready",
      "true",
    );
    await expect(page.locator(".pdf-zoom-hud")).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
    await chrome.locator(".viewer-chrome-button").first().click();
    await expect(page).toHaveURL(/\/kidung$/);
    await expect(page.locator(".pujian-list")).toBeVisible();
    await expect(page.locator(".lyrics-sheet")).toHaveCount(0);
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
    await expect(page.locator(".lyrics-sheet").first()).toBeVisible();
    await expect(page.locator(".pdf-zoom-hud")).toHaveCount(0);
    await page.locator(".hymn-more-actions-summary").click();
    const settings = page.locator(".hymn-reader-settings-summary");
    await expect(settings).toHaveAttribute("aria-label", labels.reader);
    await settings.click();
    const group = page.locator(".hymn-reading-settings");
    await expect(group).toBeVisible();
    await expect(group).toHaveCSS("overflow", "visible");
    await expect(group.locator("summary")).toHaveText(labels.spacing);
  });
}

test("a PDF-only distributed song has no empty music disclosure", async ({
  page,
}) => {
  await page.route("**/offline/hymn-catalog.json", async (route) => {
    const response = await route.fetch();
    const corpus = await response.json();
    corpus.items.push({
      id: "hymne-999",
      book: "english",
      assetCode: "HYMNE",
      number: 999,
      title: "PDF-only fixture",
      verses: ["Fixture lyrics"],
      lyrics: "Fixture lyrics",
      midiPath: "assets/midi/missing-fixture.mid",
      pdfPath: "assets/data/fixture.pdf",
    });
    await route.fulfill({ json: corpus });
  });
  await page.goto("/GYSApp-Tauri/kidung/hymne-999?mode=pdf");
  const chrome = page.locator(".hymn-pdf-viewer-chrome.is-no-music");
  await expect(chrome).toBeVisible();
  await expect(chrome).toContainText("PDF-only fixture");
  await expect(chrome.locator(".pdf-music-menu")).toHaveCount(0);
});

test("catalog titles resize without clipping and sit directly on the page", async ({
  page,
}) => {
  await page.goto("/GYSApp-Tauri/kidung");
  const labels = page.locator(".pujian-title-label");
  await expect(labels.first()).toBeVisible();
  const shell = page.locator(".hymn-catalog-shell");
  await expect(shell.locator(".kidung-catalog-summary")).toHaveCount(0);
  await expect(page.locator(".kidung-mode-cycle")).toBeVisible();
  await expect(shell).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(shell).toHaveCSS("box-shadow", "none");
  await expect(shell).toHaveCSS("border-top-width", "0px");
  // Include the rows normally skipped below the viewport.
  await page.addStyleTag({
    content:
      ".hymn-page .pujian-list > .pujian-item { content-visibility: visible }",
  });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  for (const width of [320, 390, 768, 1180, 1360]) {
    await page.setViewportSize({ width, height: 810 });
    const metrics = await labels.evaluateAll((nodes) => {
      const sizes = nodes.map((node) =>
        parseFloat(getComputedStyle(node).fontSize),
      );
      const clipped = nodes.filter((node) => {
        const button = node.parentElement!;
        return [node, button].some(
          (el) =>
            el.scrollWidth > el.clientWidth + 1 ||
            el.scrollHeight > el.clientHeight + 1,
        );
      });
      return {
        clipped: clipped.length,
        min: Math.min(...sizes),
        max: Math.max(...sizes),
      };
    });
    expect(metrics.clipped, String(width)).toBe(0);
    expect(metrics.min).toBeLessThan(metrics.max);
  }
});
