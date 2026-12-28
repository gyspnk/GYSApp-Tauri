import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("a new reader can start from Home without an empty activity dead end", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/");
  const start = page.getByRole("link", { name: "Mulai membaca", exact: true });
  await expect(start).toBeVisible();
  await start.click();
  await expect(page).toHaveURL(/\/bible$/);
  await expect(page.locator(".verse-row").first()).toBeVisible();
});

test("tablet literature shelves keep readable titles and reachable last cards", async ({
  page,
}, testInfo) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  for (const width of [600, 768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/GYSApp-Tauri/literatur");
    const cards = page.locator(".literature-shelf-item");
    await expect(cards.first()).toBeVisible();
    // Wait for the real catalogue, not the reserved shelf: the count line only
    // exists once the items are in, and measuring a skeleton reports no box.
    await expect(page.locator(".catalog-filter-status")).toContainText(/\d/);
    const title = await cards.first().locator("strong").boundingBox();
    expect(title, "the first cover keeps a title box").not.toBeNull();
    expect(title!.width).toBeGreaterThanOrEqual(130);
    await cards.last().scrollIntoViewIfNeeded();
    const last = await cards.last().boundingBox();
    expect(last, "the last card keeps a box").not.toBeNull();
    expect(last!.x).toBeGreaterThanOrEqual(0);
    expect(last!.x + last!.width).toBeLessThanOrEqual(width);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`literature-tablet-${width}.png`),
      animations: "disabled",
    });
  }
});

for (const width of [390, 1440]) {
  test(`review complete UI surfaces at ${width}px`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route(/^https:\/\//, (route) => route.abort());
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const [name, route, ready] of [
      ["home", "/", ".home-grid"],
      ["bible", "/bible", ".verse-row"],
      ["kidung", "/kidung", ".pujian-title"],
      ["hymn-text", "/kidung/hymn-001?mode=lyrics", ".lyrics-sheet"],
      ["playlist", "/kidung?section=playlist", ".kidung-queue-surface"],
      ["hymn-settings", "/kidung?section=settings", ".kidung-settings-layout"],
      ["faith", "/iman", ".faith-row"],
      ["literature", "/literatur", ".literature-row"],
      ["suara", "/suara", ".suara-library-item"],
      ["sauh", "/sauh", ".sauh-page"],
      ["settings", "/lainnya", ".more-setting-row"],
    ]) {
      await page.goto(`/GYSApp-Tauri${route}`);
      await expect(page.locator(ready!).first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`${name}-${width}.png`),
        animations: "disabled",
      });
    }
    expect(errors).toEqual([]);
  });
}

test("route motion leaves fixed reading dialogs attached to the viewport", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/GYSApp-Tauri/bible");
  await expect(page.locator(".verse-text").first()).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".route-view")
        .evaluate((element) => getComputedStyle(element).transform),
    )
    .toBe("none");
  await page.locator(".verse-text").first().click();
  await page.getByRole("button", { name: "Catatan ayat", exact: true }).click();
  const backdrop = page.locator(".bible-notes-backdrop");
  await expect(backdrop).toBeVisible();
  const box = (await backdrop.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.y).toBe(0);
  expect(box.width).toBe(390);
  expect(box.height).toBe(844);
});

test("search entrance motion preserves its 44px close target", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/GYSApp-Tauri/iman");
  await page.locator(".search-trigger").click();
  const dialog = page.locator(".global-search");
  await expect(dialog).toBeVisible();
  await dialog.evaluate((element) => {
    for (const animation of element.getAnimations()) {
      animation.pause();
      animation.currentTime = 0;
    }
  });
  // The paused entrance scales the dialog to 0.98, so the painted box is
  // 43.12px while the layout target stays 44px. The accessible target is the
  // layout box; the transform is temporary motion, not a smaller control.
  const close = dialog.locator(".global-search-close");
  const layout = await close.evaluate((element) => ({
    width: element.offsetWidth,
    height: element.offsetHeight,
  }));
  expect(layout.width).toBeGreaterThanOrEqual(44);
  expect(layout.height).toBeGreaterThanOrEqual(44);
  await dialog.locator("input").press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".search-trigger")).toBeFocused();
});

test("the home verse sits flat on the canvas, with or without a pointer", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/");
  const panel = page.locator(".verse-panel").first();
  await expect(panel).toBeVisible();
  await expect
    .poll(() => panel.evaluate((el) => getComputedStyle(el).boxShadow))
    .toBe("none");
  const surface = await panel.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(surface).not.toBe("rgba(0, 0, 0, 0)");
  await panel.hover();
  await expect
    .poll(() => panel.evaluate((el) => getComputedStyle(el).boxShadow))
    .toBe("none");
});

test("missing daily artwork stays compact while keeping the reading action", async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date("2026-10-01T08:00:00+07:00"));
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.route("**/offline/sauh.json", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: "sbj261001",
            title: "Renungan hari ini",
            reference: "Yohanes 3:16",
            verse: "Karena begitu besar kasih Allah akan dunia ini.",
            body: "Renungan.",
            url: "https://tjc.org/id/gerakan-baca-alkitab/sbj261001/",
            updatedAt: "2026-10-01T01:00:00Z",
            source: "tjc.org",
          },
        ],
      },
    }),
  );
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/GYSApp-Tauri/");
    await expect(
      page.locator('.sauh-image-wrap[data-image-state="missing"]'),
    ).toBeAttached();
    // A missing image now removes the media layer entirely at every width, so
    // the verse reads on the page surface instead of a tinted void.
    // The media layer keeps no box at all now, so no tinted void is left above
    // the copy. Below 900 px the panel still stretches to the shared grid row,
    // which is why only the wide layout asserts a content-height panel.
    await expect(page.locator(".sauh-card-media")).toBeHidden();
    const mediaHeight = await page
      .locator(".sauh-card-media")
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(mediaHeight).toBe(0);
    const panel = (await page.locator(".verse-panel").boundingBox())!;
    const content = (await page.locator(".sauh-card-content").boundingBox())!;
    expect(panel.height).toBeGreaterThan(120);
    if (width >= 900)
      expect(panel.height - content.height).toBeLessThanOrEqual(8);
    await expect(
      page.getByRole("link", { name: "Baca Lebih Lanjut →" }),
    ).toBeVisible();
  }
});

test("reduced motion covers search, settings disclosures, menus and loading artwork", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/GYSApp-Tauri/lainnya");
  await page.locator('[data-setting="appearance"] > summary').click();
  await page.getByRole("combobox", { name: "Pilih Tema", exact: true }).click();
  await expect(page.getByRole("listbox")).toBeVisible();
  for (const selector of [
    ".route-view",
    ".more-setting-row > svg",
    ".control-select-menu",
  ]) {
    expect(
      await page
        .locator(selector)
        .first()
        .evaluate((element) => ({
          animation: getComputedStyle(element).animationName,
          transition: getComputedStyle(element).transitionDuration,
        })),
    ).toEqual({ animation: "none", transition: "0s" });
  }
});

for (const [locale, label] of [
  ["id", "Jelajahi koleksi"],
  ["en", "Explore the collection"],
  ["zh", "探索馆藏"],
] as const) {
  test(`collection hub remains discoverable and usable (${locale})`, async ({
    page,
  }, testInfo) => {
    await page.addInitScript(
      (locale) =>
        localStorage.setItem(
          "gys-shell-settings-v1",
          JSON.stringify({ version: 1, locale, theme: "light" }),
        ),
      locale,
    );
    await page.route(/^https:\/\//, (route) => route.abort());
    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/GYSApp-Tauri/lainnya");
      const hub = page.getByRole("navigation", { name: label, exact: true });
      await expect(hub.getByRole("link")).toHaveCount(3);
      for (const route of ["literatur", "suara", "sauh"]) {
        const link = hub.locator(`a[href$='/${route}']`);
        await expect(link).toBeVisible();
        const box = (await link.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      }
      await page.screenshot({
        path: testInfo.outputPath(`hub-${locale}-${width}.png`),
        animations: "disabled",
      });
      await hub.locator("a[href$='/literatur']").click();
      await expect(page).toHaveURL(/\/literatur$/);
      await expect(page.locator(".literature-row").first()).toBeVisible();
    }
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`header and active navigation remain readable across layouts on ${theme}`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.addInitScript(
      (theme) =>
        localStorage.setItem(
          "gys-shell-settings-v1",
          JSON.stringify({ version: 1, locale: "id", theme }),
        ),
      theme,
    );
    await page.route(/^https:\/\//, (route) => route.abort());
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/GYSApp-Tauri/kidung");
      await expect(page.locator(".pujian-item").first()).toBeVisible({
        timeout: 15_000,
      });
      const result = await new AxeBuilder({ page })
        .include(".topbar")
        .include(".navigation-shell")
        .withRules(["color-contrast"])
        .analyze();
      expect(result.violations).toEqual([]);
    }
  });
}

test("reader icons stay centered and compact actions retain accessible names", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
    const toolbar = page.locator(".hymn-text-toolbar");
    await expect(toolbar).toBeVisible({ timeout: 15_000 });
    const offsets = await toolbar
      .locator(".detail-actions > .hymn-action")
      .evaluateAll((buttons) =>
        // Wider chrome shows a caption beside the glyph; only icon-only
        // buttons are expected to centre their icon.
        buttons
          .filter((button) => {
            const caption = button.querySelector(".hymn-action-caption");
            return (
              !caption ||
              caption.getBoundingClientRect().width === 0 ||
              getComputedStyle(caption).display === "none"
            );
          })
          .map((button) => {
            const box = button.getBoundingClientRect();
            const icon = button.querySelector("svg")!.getBoundingClientRect();
            return {
              x: Math.abs(box.x + box.width / 2 - icon.x - icon.width / 2),
              y: Math.abs(box.y + box.height / 2 - icon.y - icon.height / 2),
            };
          }),
      );
    for (const offset of offsets) {
      expect(offset.x).toBeLessThanOrEqual(1);
      expect(offset.y).toBeLessThanOrEqual(1);
    }
    await toolbar.locator(".hymn-more-actions-summary").click();
    const actions = toolbar.locator(
      ".hymn-more-actions-panel > button.hymn-action, .hymn-autoscroll-btn, .hymn-reader-settings-summary",
    );
    expect(await actions.count()).toBeGreaterThan(0);
    // Reader chrome keeps 32px buttons for a fine pointer and 44px for touch.
    const minTarget = (await page.evaluate(
      () => matchMedia("(pointer: coarse)").matches,
    ))
      ? 44
      : 32;
    for (const action of await actions.all()) {
      await expect(action).toHaveAccessibleName(/\S/);
      const box = (await action.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(minTarget);
      expect(box.height).toBeGreaterThanOrEqual(minTarget);
      if (await action.locator("svg").count())
        await expect(action.locator("svg").first()).toBeVisible();
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.goto("/GYSApp-Tauri/bible");
    const picker = page.locator(".reader-context-book-picker");
    await expect(picker).toContainText("Kejadian 1");
    const button = (await picker.boundingBox())!;
    const chevron = (await picker
      .locator(".picker-chevron svg")
      .boundingBox())!;
    expect(
      Math.abs(button.y + button.height / 2 - chevron.y - chevron.height / 2),
    ).toBeLessThanOrEqual(1);
  }
});

test("home literature covers stand at 2:3 with the title underneath", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/GYSApp-Tauri/");
  const shelf = page.locator(".home-literature-shelf");
  await expect(shelf).toBeVisible();
  const card = shelf.locator(".suara-library-item").first();
  await expect(card).toBeVisible();
  // The cover is a book face, not a framed card: 2:3, no border, title below.
  const cover = (await card.locator(".suara-card-media").boundingBox())!;
  expect(Math.abs(cover.width / cover.height - 2 / 3)).toBeLessThan(0.04);
  await expect(card).toHaveCSS("border-top-width", "0px");
  const title = (await card.locator("strong").boundingBox())!;
  expect(title.y).toBeGreaterThanOrEqual(cover.y + cover.height - 1);
  // The next cover peeks in from the right edge, so the swipe is discoverable.
  const second = (await shelf
    .locator(".suara-library-item")
    .nth(1)
    .boundingBox())!;
  expect(second.x).toBeLessThan(390);
});

test("expressive motion animates Home, Kidung and Faith interactions under no-preference and stills under reduce", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/GYSApp-Tauri/");
  await expect(page.locator(".home-grid")).toBeVisible();
  const homeActive = await page.evaluate(() => {
    const resume = document.querySelector(".continue-panel")!;
    const searchIcon = document.querySelector(".search-trigger svg")!;
    const navIcon = document.querySelector(".nav-item svg")!;
    const verse = document.querySelector(".verse-panel")!;
    return {
      resumeAnim: getComputedStyle(resume).animationName,
      resumeAnimDur: Number.parseFloat(
        getComputedStyle(resume).animationDuration,
      ),
      verseAnim: getComputedStyle(verse).animationName,
      verseShadow: getComputedStyle(verse).boxShadow,
      searchIconTrans: Number.parseFloat(
        getComputedStyle(searchIcon).transitionDuration,
      ),
      navIconTrans: Number.parseFloat(
        getComputedStyle(navIcon).transitionDuration,
      ),
    };
  });
  expect(homeActive.resumeAnim).toBe("home-surface-in");
  expect(homeActive.resumeAnimDur).toBeGreaterThan(0);
  expect(homeActive.verseAnim).toBe("home-surface-in");
  expect(homeActive.verseShadow).toBe("none");
  expect(homeActive.searchIconTrans).toBeGreaterThan(0);
  expect(homeActive.navIconTrans).toBeGreaterThan(0);

  await page.goto("/GYSApp-Tauri/iman");
  await expect(
    page.locator(".faith-row > .faith-number").first(),
  ).toBeVisible();
  const faithActive = await page.evaluate(() => {
    const searchBar = document.querySelector(".faith-search-bar")!;
    const item = document.querySelector(".faith-rows > .faith-row-item")!;
    const num = document.querySelector(".faith-row > .faith-number")!;
    const stmt = document.querySelector(".faith-statement")!;
    return {
      searchAnim: getComputedStyle(searchBar).animationName,
      itemAnim: getComputedStyle(item).animationName,
      numTrans: Number.parseFloat(getComputedStyle(num).transitionDuration),
      stmtTrans: Number.parseFloat(getComputedStyle(stmt).transitionDuration),
    };
  });
  expect(faithActive.searchAnim).toBe("surface-rise-in");
  expect(faithActive.itemAnim).toBe("catalogue-row-in");
  expect(faithActive.numTrans).toBeGreaterThan(0);
  expect(faithActive.stmtTrans).toBeGreaterThan(0);

  await page.goto("/GYSApp-Tauri/bible");
  await expect(
    page.locator(".bible-reader .verse-list > div > .verse-row").first(),
  ).toBeVisible();
  const bibleActive = await page.evaluate(() => {
    const row = document.querySelector(
      ".bible-reader .verse-list > div > .verse-row",
    )!;
    const num = document.querySelector(".bible-reader .verse-number")!;
    return {
      rowAnim: getComputedStyle(row).animationName,
      numTrans: Number.parseFloat(getComputedStyle(num).transitionDuration),
    };
  });
  expect(bibleActive.rowAnim).toBe("bible-verse-in");
  expect(bibleActive.numTrans).toBeGreaterThan(0);

  await page.goto("/GYSApp-Tauri/literatur");
  await expect(page.locator(".catalog-filter-status")).toContainText(/\d/);
  await expect(
    page
      .locator(".literature-featured:not(.is-loading) .literature-shelf-item")
      .first(),
  ).toBeVisible();
  const litActive = await page.evaluate(() => {
    const intro = document.querySelector(".page > .page-intro")!;
    const item = document.querySelector(
      ".literature-featured:not(.is-loading) .literature-shelf-item",
    )!;
    const cover = document.querySelector(
      ".literature-shelf-item .literature-cover",
    )!;
    return {
      introAnim: getComputedStyle(intro).animationName,
      itemAnim: getComputedStyle(item).animationName,
      coverTrans: Number.parseFloat(getComputedStyle(cover).transitionDuration),
    };
  });
  expect(litActive.introAnim).toBe("surface-rise-in");
  expect(litActive.itemAnim).toBe("catalogue-row-in");
  expect(litActive.coverTrans).toBeGreaterThan(0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/GYSApp-Tauri/");
  await expect(page.locator(".home-grid")).toBeVisible();
  const homeReduced = await page.evaluate(() => {
    const resume = document.querySelector(".continue-panel")!;
    const searchIcon = document.querySelector(".search-trigger svg")!;
    const navIcon = document.querySelector(".nav-item svg")!;
    const verse = document.querySelector(".verse-panel")!;
    return {
      resumeAnim: getComputedStyle(resume).animationName,
      verseAnim: getComputedStyle(verse).animationName,
      searchIconTrans: getComputedStyle(searchIcon).transitionDuration,
      navIconTrans: getComputedStyle(navIcon).transitionDuration,
    };
  });
  expect(homeReduced).toEqual({
    resumeAnim: "none",
    verseAnim: "none",
    searchIconTrans: "0s",
    navIconTrans: "0s",
  });

  await page.goto("/GYSApp-Tauri/iman");
  await expect(
    page.locator(".faith-row > .faith-number").first(),
  ).toBeVisible();
  expect(
    await page.evaluate(() => ({
      searchAnim: getComputedStyle(document.querySelector(".faith-search-bar")!)
        .animationName,
      itemAnim: getComputedStyle(
        document.querySelector(".faith-rows > .faith-row-item")!,
      ).animationName,
      numTrans: getComputedStyle(
        document.querySelector(".faith-row > .faith-number")!,
      ).transitionDuration,
      stmtTrans: getComputedStyle(document.querySelector(".faith-statement")!)
        .transitionDuration,
    })),
  ).toEqual({
    searchAnim: "none",
    itemAnim: "none",
    numTrans: "0s",
    stmtTrans: "0s",
  });

  await page.goto("/GYSApp-Tauri/bible");
  await expect(
    page.locator(".bible-reader .verse-list > div > .verse-row").first(),
  ).toBeVisible();
  expect(
    await page.evaluate(() => ({
      rowAnim: getComputedStyle(
        document.querySelector(".bible-reader .verse-list > div > .verse-row")!,
      ).animationName,
      numTrans: getComputedStyle(
        document.querySelector(".bible-reader .verse-number")!,
      ).transitionDuration,
    })),
  ).toEqual({
    rowAnim: "none",
    numTrans: "0s",
  });

  await page.goto("/GYSApp-Tauri/literatur");
  await expect(page.locator(".catalog-filter-status")).toContainText(/\d/);
  await expect(
    page
      .locator(".literature-featured:not(.is-loading) .literature-shelf-item")
      .first(),
  ).toBeVisible();
  expect(
    await page.evaluate(() => ({
      introAnim: getComputedStyle(
        document.querySelector(".page > .page-intro")!,
      ).animationName,
      itemAnim: getComputedStyle(
        document.querySelector(
          ".literature-featured:not(.is-loading) .literature-shelf-item",
        )!,
      ).animationName,
      coverTrans: getComputedStyle(
        document.querySelector(".literature-shelf-item .literature-cover")!,
      ).transitionDuration,
    })),
  ).toEqual({
    introAnim: "none",
    itemAnim: "none",
    coverTrans: "0s",
  });
});

test("comfortable density enlarges touch targets and reading line-height for older adults without overflow", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    localStorage.setItem(
      "gys-ui-preferences-v1",
      JSON.stringify({ version: 1, density: "comfortable", font: "auto" }),
    );
  });
  await page.route(/^https:\/\//, (route) => route.abort());

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/GYSApp-Tauri/");
    await expect(page.locator("html")).toHaveAttribute(
      "data-ui-density",
      "comfortable",
    );
    const actionBox = (await page
      .locator(".home-page .primary-button, .home-page .quiet-button")
      .first()
      .boundingBox())!;
    expect(actionBox.height).toBeGreaterThanOrEqual(50);
    const navBox = (await page.locator(".nav-item").first().boundingBox())!;
    expect(navBox.height).toBeGreaterThanOrEqual(50);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.goto("/GYSApp-Tauri/iman");
    const faithBox = (await page.locator(".faith-row").first().boundingBox())!;
    expect(faithBox.height).toBeGreaterThanOrEqual(50);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.goto("/GYSApp-Tauri/bible");
    await expect(page.locator(".verse-content").first()).toBeVisible({
      timeout: 15_000,
    });
    const ratio = await page
      .locator(".verse-content")
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node);
        return (
          Number.parseFloat(style.lineHeight) /
          Number.parseFloat(style.fontSize)
        );
      });
    expect(ratio).toBeGreaterThanOrEqual(1.7);
    const versePaddingTop = await page
      .locator(".verse-row")
      .first()
      .evaluate((node) => Number.parseFloat(getComputedStyle(node).paddingTop));
    expect(versePaddingTop).toBeGreaterThanOrEqual(16);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.goto("/GYSApp-Tauri/kidung");
    await expect(page.locator(".add-to-playlist-btn").first()).toBeVisible();
    const playlistBtnBox = (await page
      .locator(".add-to-playlist-btn")
      .first()
      .boundingBox())!;
    expect(playlistBtnBox.height).toBeGreaterThanOrEqual(50);
    expect(playlistBtnBox.width).toBeGreaterThanOrEqual(50);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.goto("/GYSApp-Tauri/lainnya");
    await expect(page.locator(".more-setting-row").first()).toBeVisible();
    const settingRowBox = (await page
      .locator(".more-setting-row")
      .first()
      .boundingBox())!;
    expect(settingRowBox.height).toBeGreaterThanOrEqual(50);
    await page.locator('[data-setting="appearance"] > summary').click();
    const accentItem = page.locator(".accent-palette-item").first();
    await expect(accentItem).toBeVisible();
    expect((await accentItem.boundingBox())!.height).toBeGreaterThanOrEqual(50);
    const appearanceTrigger = page
      .locator(".appearance-setting-select .control-select-trigger")
      .first();
    await expect(appearanceTrigger).toBeVisible();
    expect(
      (await appearanceTrigger.boundingBox())!.height,
    ).toBeGreaterThanOrEqual(50);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
});
