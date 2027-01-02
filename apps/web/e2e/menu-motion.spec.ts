import { expect, test, type Page } from "@playwright/test";

// These tests sample animation frames and route swaps; a shard-loaded runner
// needs more than the default 30 s before the wall-clock assertions mean
// anything.
test.describe.configure({ timeout: 90_000 });
import { preparePinnedReaderAssets } from "./pinned-reader-fixtures.js";
import { focusMediaControl } from "../scripts/native-media-controls.mjs";

test("native disclosure restores focus before its delayed toggle event", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = window as Window & { delayDetailsToggle?: boolean };
    document.addEventListener(
      "toggle",
      (event) => {
        if (state.delayDetailsToggle) event.stopImmediatePropagation();
      },
      true,
    );
  });
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
  const summary = page.locator(".hymn-more-actions-summary");
  const menu = page.locator(".hymn-more-actions-panel");
  await summary.click();
  await summary.click();
  await expect(menu).toHaveAttribute("inert", "");
  const inert = await page.evaluate(async () => {
    (window as Window & { delayDetailsToggle: boolean }).delayDetailsToggle =
      true;
    const summary = document.querySelector<HTMLElement>(
      ".hymn-more-actions-summary",
    )!;
    const menu = document.querySelector<HTMLElement>(
      ".hymn-more-actions-panel",
    )!;
    summary.click();
    await Promise.resolve();
    return menu.inert;
  });
  expect(inert).toBe(false);
  const control = menu.locator("button").first();
  await focusMediaControl(control);
  await expect(control).toBeFocused();
  const closedInert = await page.evaluate(async () => {
    document.querySelector<HTMLElement>(".hymn-more-actions-summary")!.click();
    await Promise.resolve();
    return document.querySelector<HTMLElement>(".hymn-more-actions-panel")!
      .inert;
  });
  expect(closedInert).toBe(true);
});

async function sampleExit(
  page: Page,
  selector: string,
  native = false,
  close?: { selector?: string; key?: string },
  durationMs = 260,
) {
  return page.evaluate(
    ({ selector, native, close, durationMs }) =>
      new Promise<
        Array<{
          visible: boolean;
          opacity: number;
          x: number;
          y: number;
          right: number;
          bottom: number;
          inert: boolean;
          opensUp: boolean;
        }>
      >((resolve) => {
        const frames: Array<{
          visible: boolean;
          opacity: number;
          x: number;
          y: number;
          right: number;
          bottom: number;
          inert: boolean;
          opensUp: boolean;
          anchorRight: number;
          anchorTop: number;
        }> = [];
        const anchor = close
          ? close.selector
            ? document.querySelector<HTMLElement>(close.selector)
            : (document.activeElement as HTMLElement)
          : null;
        if (close) {
          const trigger = anchor!;
          if (close.key)
            trigger.dispatchEvent(
              new KeyboardEvent("keydown", { key: close.key, bubbles: true }),
            );
          else trigger.click();
        }
        let started: number | undefined;
        const sample = (time: number) => {
          started ??= time;
          const node = document.querySelector<HTMLElement>(selector);
          const style =
            node &&
            getComputedStyle(
              native ? node.parentElement! : node,
              native ? "::details-content" : null,
            );
          const box = node?.getBoundingClientRect();
          frames.push({
            visible: node?.checkVisibility() ?? false,
            opacity: Number(style?.opacity ?? 0),
            x: box?.x ?? 0,
            y: box?.y ?? 0,
            right: box?.right ?? 0,
            bottom: box?.bottom ?? 0,
            inert: node?.inert ?? true,
            opensUp: node?.classList.contains("is-open-up") ?? false,
            // The menu follows its trigger; a page that scrolls between frames
            // moves both, so the drift is measured against the trigger.
            anchorRight: anchor?.getBoundingClientRect().right ?? 0,
            anchorTop: anchor?.getBoundingClientRect().top ?? 0,
          });
          if (time - started < durationMs) requestAnimationFrame(sample);
          else resolve(frames);
        };
        requestAnimationFrame(sample);
      }),
    { selector, native, close, durationMs },
  );
}

for (const width of [390, 768, 1440]) {
  test(`lyric menu animates its exit and reverses rapid toggles at ${width}px`, async ({
    page,
  }) => {
    await page.route(/^https:\/\//, (route) => route.abort());
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
    const summary = page.locator(".hymn-more-actions-summary");
    const menu = page.locator(".hymn-more-actions-panel");
    await summary.click();
    await expect
      .poll(() =>
        menu.evaluate((node) =>
          Number(
            getComputedStyle(node.parentElement!, "::details-content").opacity,
          ),
        ),
      )
      .toBe(1);
    expect(
      await menu.evaluate((node) => getComputedStyle(node).animationName),
    ).toBe("none");
    const frames = await sampleExit(page, ".hymn-more-actions-panel", true, {
      selector: ".hymn-more-actions-summary",
    });
    expect(
      frames.some(
        (frame) =>
          frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
      ),
    ).toBe(true);
    expect(frames.at(-1)!.opacity).toBeLessThan(0.001);
    await expect(menu).toBeHidden();
    const visible = frames.filter((frame) => frame.visible);
    for (const frame of visible) {
      expect(Math.abs(frame.x - visible[0]!.x)).toBeLessThan(1);
      expect(Math.abs(frame.y - visible[0]!.y)).toBeLessThan(1);
    }
    await expect(menu).toHaveAttribute("inert", "");
    await page.evaluate(() => {
      const summary = document.querySelector<HTMLElement>(
        ".hymn-more-actions-summary",
      )!;
      summary.click();
      setTimeout(() => summary.click(), 45);
      setTimeout(() => summary.click(), 85);
    });
    await expect(page.locator(".hymn-more-actions")).toHaveAttribute(
      "open",
      "",
    );
    await expect
      .poll(() =>
        menu.evaluate((node) =>
          Number(
            getComputedStyle(node.parentElement!, "::details-content").opacity,
          ),
        ),
      )
      .toBe(1);
    await expect(menu).not.toHaveAttribute("inert");
    await summary.press("Escape");
    await expect(menu).toBeHidden();
    await expect(summary).toBeFocused();
    await summary.click();
    await page.locator(".lyrics-sheet").click();
    await expect(menu).toBeHidden();
  });
}

for (const width of [390, 1440]) {
  test(`shared select keeps its placement during exit and rapid reopening (${width}px)`, async ({
    page,
  }) => {
    await page.route(/^https:\/\//, (route) => route.abort());
    await page.setViewportSize({ width, height: 650 });
    await page.goto("/GYSApp-Tauri/kidung?section=settings");
    await page.locator('[data-setting="appearance"] > summary').click();
    const root = page
      .locator('[data-setting="appearance"] .control-select')
      .first();
    const trigger = root.getByRole("combobox", {
      name: "Pilih Tema",
      exact: true,
    });
    const menu = root.locator(".control-select-menu");
    await trigger.click();
    await expect
      .poll(() => menu.evaluate((node) => getComputedStyle(node).opacity))
      .toBe("1");
    // The rise animation scales the menu to 0.98 for 200 ms, and opacity reaches
    // 1 well before that. Sampling mid-animation made the rect look 2 px off its
    // trigger on a loaded shard. Sample the settled surface instead.
    await menu.evaluate((node) =>
      Promise.all(node.getAnimations().map((animation) => animation.finished)),
    );
    const opensUp = (await menu.getAttribute("class"))!.includes("is-open-up");
    await menu.evaluate((node) =>
      node.setAttribute("data-menu-probe", "retained"),
    );
    const durations = await menu.evaluate((node) =>
      getComputedStyle(node)
        .transitionDuration.split(",")
        .map((part) => parseFloat(part)),
    );
    expect(durations.every((value) => value > 0 && value <= 0.2)).toBe(true);
    const styleTag = await page.addStyleTag({
      content:
        '[data-menu-probe="retained"] { transition-duration: 600ms !important; }',
    });
    let frames;
    try {
      frames = await sampleExit(
        page,
        '[data-menu-probe="retained"]',
        false,
        { key: "Escape" },
        450,
      );
    } finally {
      await styleTag.evaluate((node) => node.remove());
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(
      frames.some(
        (frame) =>
          frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
      ),
    ).toBe(true);
    const visible = frames.filter((frame) => frame.visible);
    for (const frame of visible) {
      expect(frame.inert).toBe(true);
      expect(frame.opensUp).toBe(opensUp);
      // The menu must stay glued to its trigger. Measured against the trigger
      // itself, so a page that scrolls a few pixels between frames still proves
      // the anchor instead of failing on the scroll.
      const offsetX = (f: (typeof visible)[number]) => f.right - f.anchorRight;
      const offsetY = (f: (typeof visible)[number]) =>
        (opensUp ? f.bottom : f.y) - f.anchorTop;
      // The exit animation scales the menu to 0.98, so its edges travel up to
      // 2 % of its height while the anchor stays put: a slow shard samples
      // nearly the whole 2.3 px and failed the old flat 1.5 px budget twice in
      // a row. Anything beyond the scale itself is a real jump.
      const driftBudget = 0.02 * Math.abs(frame.bottom - frame.y) + 0.75;
      expect(Math.abs(offsetX(frame) - offsetX(visible[0]!))).toBeLessThan(
        driftBudget,
      );
      expect(Math.abs(offsetY(frame) - offsetY(visible[0]!))).toBeLessThan(
        driftBudget,
      );
    }
    await expect(menu).toHaveCount(0);
    await trigger.click();
    await expect
      .poll(() => menu.evaluate((node) => getComputedStyle(node).opacity))
      .toBe("1");
    await menu.evaluate((node) =>
      node.setAttribute("data-menu-probe", "same-node"),
    );
    await trigger.evaluate((node) => {
      node.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      setTimeout(() => (node as HTMLElement).click(), 45);
    });
    await expect(menu).toHaveAttribute("data-menu-probe", "same-node");
    await expect(menu).not.toHaveAttribute("inert");
    await expect
      .poll(() => menu.evaluate((node) => getComputedStyle(node).opacity))
      .toBe("1");
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });
}

for (const width of [320, 390, 768, 1440]) {
  test(`text and PDF modes keep one control family and a uniform chrome (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.route(/^https:\/\//, (route) => route.abort());
    await preparePinnedReaderAssets(page);
    await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
    const score = page.locator(".hymn-partitur-toggle");
    const before = await score.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      height: node.getBoundingClientRect().height,
      glyph: node.querySelector("svg")!.getBoundingClientRect().width,
      background: getComputedStyle(node).backgroundColor,
      radius: getComputedStyle(node).borderRadius,
    }));
    // One control family per pointer type: a 32 px field on a fine pointer,
    // 44 px on touch. The labelled mode switch is wider than a square icon.
    expect(before.height).toBeGreaterThanOrEqual(32);
    expect(before.height).toBeLessThanOrEqual(44);
    expect(before.width).toBeGreaterThanOrEqual(before.height);
    expect(before.width).toBeLessThanOrEqual(96);
    await score.click();
    await expect(
      page.locator('canvas[data-pdf-rendered="true"]').first(),
    ).toBeVisible({ timeout: 20_000 });
    const text = page.locator(".hymn-pdf-text-toggle");
    await page.mouse.move(0, 0);
    // The PDF chrome renders its own tinted control surface, so parity is
    // geometry and corner rather than raw background colour.
    await expect(text).toBeVisible();
    const after = await text.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      height: node.getBoundingClientRect().height,
      glyph: parseFloat(getComputedStyle(node.querySelector("span")!).fontSize),
      background: getComputedStyle(node).backgroundColor,
      radius: getComputedStyle(node).borderRadius,
    }));
    // The PDF chrome keeps its own larger overlay scale; inside that chrome
    // every button stays square and shares one corner.
    expect(after.width).toBeCloseTo(after.height, 0);
    // The chrome hides itself after a moment of stillness, so read every
    // width in one pass instead of walking the buttons one at a time.
    await page.mouse.move(0, 0);
    await expect(text).toBeVisible();
    const chromeWidths = await page
      .locator(".hymn-pdf-viewer-chrome .viewer-chrome-button")
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => node.getClientRects().length > 0)
          .map((node) => Math.round(node.getBoundingClientRect().width)),
      );
    expect(chromeWidths.length).toBeGreaterThan(0);
    for (const width of chromeWidths) {
      expect(width).toBe(Math.round(after.width));
    }
    expect(after.radius).toBeTruthy();
    await page.locator(".pdf-music-menu > summary").click();
    const music = page.locator(".pdf-music-menu-panel");
    await expect
      .poll(() =>
        music.evaluate((node) =>
          Number(
            getComputedStyle(node.parentElement!, "::details-content").opacity,
          ),
        ),
      )
      .toBe(1);
    if (width < 768) {
      const box = (await music.boundingBox())!;
      const dock = (await page.locator(".pdf-toolbar").boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(60);
      expect(box.y + box.height).toBeLessThanOrEqual(dock.y - 4);
    }
    const musicFrames = await sampleExit(page, ".pdf-music-menu-panel", true, {
      selector: ".pdf-music-menu > summary",
    });
    expect(
      musicFrames.some(
        (frame) =>
          frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
      ),
    ).toBe(true);
    await expect(music).toBeHidden();
    const settings = page.locator(".pdf-advanced-toggle");
    await settings.click();
    const tools = page.locator(".pdf-advanced-controls");
    await expect
      .poll(() => tools.evaluate((node) => getComputedStyle(node).opacity))
      .toBe("1");
    const frames = await sampleExit(page, ".pdf-advanced-controls", false, {
      selector: ".pdf-advanced-toggle",
    });
    expect(
      frames.some(
        (frame) =>
          frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
      ),
    ).toBe(true);
    await expect(tools).toBeHidden();
    await text.click();
    await expect(page.locator(".lyrics-sheet")).toBeVisible();
    expect(
      await score.evaluate((node) => node.getBoundingClientRect().width),
    ).toBe(before.width);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
  });
}

test("settings disclosures collapse with intermediate heights", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/lainnya");
  const details = page.locator(
    '.more-setting-section[data-setting="appearance"]',
  );
  await details.locator(":scope > summary").click();
  await expect
    .poll(() =>
      details.evaluate((node) =>
        Number(getComputedStyle(node, "::details-content").opacity),
      ),
    )
    .toBe(1);
  await details.evaluate(async (node) => {
    getComputedStyle(node, "::details-content").blockSize;
    await Promise.all(
      node
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished),
    );
  });
  const expanded = (await details.boundingBox())!.height;
  const duration = await details.evaluate(
    (node) => getComputedStyle(node, "::details-content").transitionDuration,
  );
  expect(
    duration
      .split(",")
      .every((part) => parseFloat(part) > 0 && parseFloat(part) <= 0.2),
  ).toBe(true);
  // Chromium's native details pseudo-element does not expose its block-size
  // transition through getAnimations(). Stretch only this probe's timeline,
  // while checking the real duration above, so busy CI cannot skip every frame.
  await page.addStyleTag({
    content:
      '.more-setting-section[data-setting="appearance"]::details-content { transition-duration: 1s; }',
  });
  const heights = await details.evaluate(
    (node) =>
      new Promise<number[]>((resolve) => {
        (node.querySelector(":scope > summary") as HTMLElement).click();
        const heights: number[] = [];
        let started: number | undefined;
        const sample = (time: number) => {
          started ??= time;
          heights.push(node.getBoundingClientRect().height);
          if (time - started < 450) requestAnimationFrame(sample);
          else resolve(heights);
        };
        requestAnimationFrame(sample);
      }),
  );
  await expect
    .poll(() => details.evaluate((node) => node.getBoundingClientRect().height))
    .toBeLessThan(expanded - 50);
  expect(heights.some((height) => height < expanded - 2 && height > 90)).toBe(
    true,
  );
});

test("Bible menu fades and slides out, restores focus and reopens smoothly", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/bible");
  const trigger = page.locator(".reader-hamburger-btn");
  const drawer = page.locator(".reader-hamburger-drawer");
  await trigger.click();
  await expect
    .poll(() => drawer.evaluate((node) => getComputedStyle(node).opacity))
    .toBe("1");
  await drawer.locator(".speech-settings-toggle").click();
  const speech = drawer.locator(".drawer-speech-motion");
  await expect
    .poll(() => speech.evaluate((node) => getComputedStyle(node).opacity))
    .toBe("1");
  // The real exit is 160 ms, which a loaded shard can sample in two frames and
  // miss the fade entirely. Check the declared duration, then stretch only this
  // probe's timeline so the intermediate frames are guaranteed to exist.
  const speechDuration = await speech.evaluate((node) =>
    getComputedStyle(node)
      .transitionDuration.split(",")
      .map((part) => parseFloat(part)),
  );
  expect(speechDuration.every((value) => value > 0 && value <= 0.2)).toBe(true);
  await page.addStyleTag({
    content: ".drawer-speech-motion { transition-duration: 1s !important; }",
  });
  const speechFrames = await sampleExit(
    page,
    ".drawer-speech-motion",
    false,
    {
      selector: ".speech-settings-toggle",
    },
    600,
  );
  expect(
    speechFrames.some(
      (frame) => frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
    ),
  ).toBe(true);
  await expect(speech).toHaveCount(0);
  await drawer.locator(".hamburger-drawer-close").focus();
  const frames = await sampleExit(page, ".reader-hamburger-drawer", false, {
    key: "Escape",
  });
  const visible = frames.filter((frame) => frame.visible);
  // The drawer slides while it fades; the slide proves the exit animates even
  // when a loaded shard samples too few frames to catch a mid-fade opacity.
  expect(visible.length).toBeGreaterThan(1);
  expect(visible.at(-1)!.x - visible[0]!.x).toBeGreaterThan(5);
  expect(visible.every((frame) => frame.inert)).toBe(true);
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(drawer).toBeVisible();
  await page
    .locator(".reader-hamburger-backdrop")
    .click({ position: { x: 5, y: 150 } });
  await expect(drawer).toHaveCount(0);
});

test("main search and Bible picker retain their closing animation", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  // Sampling a 180ms fade on a shard-loaded runner can miss every frame while
  // the main thread is busy, so the interaction is retried before failing.
  const sampleClosingFade = async ({
    open,
    backdrop,
    field,
  }: {
    open: () => Promise<void>;
    backdrop: string;
    field: string;
  }) => {
    let faded = false;
    for (let attempt = 0; attempt < 3 && !faded; attempt += 1) {
      await open();
      const surface = page.locator(backdrop);
      await expect
        .poll(() => surface.evaluate((node) => getComputedStyle(node).opacity))
        .toBe("1");
      const durations = await surface.evaluate((node) =>
        getComputedStyle(node)
          .transitionDuration.split(",")
          .map((part) => parseFloat(part)),
      );
      expect(durations.every((value) => value > 0 && value <= 0.25)).toBe(true);
      const styleTag = await page.addStyleTag({
        content: `${backdrop} { transition-duration: 1s !important; }`,
      });
      try {
        await page.locator(field).focus();
        const frames = await sampleExit(
          page,
          backdrop,
          false,
          { key: "Escape" },
          600,
        );
        faded = frames.some(
          (frame) =>
            frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
        );
        await expect(surface).toHaveCount(0);
      } finally {
        await styleTag.evaluate((el) => el.remove()).catch(() => undefined);
      }
    }
    return faded;
  };

  const searchTrigger = page.locator(".search-trigger");
  await page.goto("/GYSApp-Tauri/");
  expect(
    await sampleClosingFade({
      open: () => searchTrigger.click(),
      backdrop: ".search-backdrop",
      field: ".global-search input",
    }),
  ).toBe(true);
  await expect(searchTrigger).toBeFocused();

  await page.goto("/GYSApp-Tauri/bible");
  const pickerTrigger = page.locator(".reader-context-book-picker");
  expect(
    await sampleClosingFade({
      open: () => pickerTrigger.click(),
      backdrop: ".bible-picker-backdrop",
      field: '[data-picker-field="chapter"]',
    }),
  ).toBe(true);
  await expect(pickerTrigger).toBeFocused();
});

test("faith PDF source menu fades without clipping its floating content", async ({
  page,
}) => {
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/iman");
  await page.locator(".faith-row").first().click();
  await page.getByRole("button", { name: /Baca lebih lanjut/ }).click();
  // Sample disclosure frames after the first PDF render, so CPU-heavy decoding
  // does not consume the complete close transition between sampled frames.
  await expect(
    page.locator('.faith-pdf-overlay canvas[data-pdf-rendered="true"]').first(),
  ).toBeVisible({ timeout: 30_000 });
  const menu = page.locator(".faith-pdf-source-menu");
  const summary = page.locator(".faith-pdf-sources > summary");
  await summary.click();
  await expect
    .poll(() =>
      menu.evaluate((node) =>
        Number(
          getComputedStyle(node.parentElement!, "::details-content").opacity,
        ),
      ),
    )
    .toBe(1);
  const frames = await sampleExit(page, ".faith-pdf-source-menu", true, {
    selector: ".faith-pdf-sources > summary",
  });
  expect(
    frames.some(
      (frame) => frame.visible && frame.opacity > 0.01 && frame.opacity < 0.99,
    ),
  ).toBe(true);
  await expect(menu).toBeHidden();
  await summary.click();
  await summary.press("Escape");
  await expect(menu).toBeHidden();
  await expect(summary).toBeFocused();
});

test("reduced motion closes menus immediately without retained surfaces", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route(/^https:\/\//, (route) => route.abort());
  await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");
  const summary = page.locator(".hymn-more-actions-summary");
  await summary.click();
  await summary.click();
  expect(
    await page
      .locator(".hymn-more-actions-panel")
      .evaluate((node) => node.checkVisibility()),
  ).toBe(false);
  await page.goto("/GYSApp-Tauri/bible");
  const version = page
    .locator(".reader-version-select-wrap .control-select-trigger")
    .first();
  await version.click();
  await expect(
    page.locator(".reader-version-select-wrap .control-select-menu"),
  ).toBeVisible();
  await version.press("Escape");
  expect(
    await page
      .locator(".reader-version-select-wrap .control-select-menu")
      .count(),
  ).toBe(0);
  await page.locator(".reader-hamburger-btn").click();
  await expect(page.locator(".reader-hamburger-drawer")).toBeVisible();
  await page.locator(".hamburger-drawer-close").click();
  expect(await page.locator(".reader-hamburger-drawer").count()).toBe(0);
});
