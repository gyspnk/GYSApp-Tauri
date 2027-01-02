import { expect, test } from "@playwright/test";

test.describe("kidung left rail collapse on desktop and landscape tablet", () => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 700 },
  ]) {
    test(`collapses and expands left song list at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.route(/^https:\/\//, (route) => route.abort());
      await page.goto("/GYSApp-Tauri/kidung/hymn-001?mode=lyrics");

      const rail = page.locator(".kidung-reader-rail");
      await expect(rail).toBeVisible({ timeout: 30_000 });
      const toggleBtn = page.locator(".kidung-rail-toggle");
      await expect(toggleBtn).toBeVisible();
      await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
      const beforeBox = (await toggleBtn.boundingBox())!;
      expect(beforeBox.width).toBeGreaterThanOrEqual(44);
      expect(beforeBox.height).toBeGreaterThanOrEqual(44);

      const paneBefore = (await page
        .locator(".kidung-reader-pane")
        .boundingBox())!;
      await toggleBtn.click();

      await expect(rail).toHaveClass(/is-collapsed/);
      await expect(toggleBtn).toBeVisible();
      await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
      const afterBox = (await toggleBtn.boundingBox())!;
      expect(afterBox.width).toBeGreaterThanOrEqual(44);
      expect(afterBox.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs(afterBox.x - beforeBox.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(afterBox.y - beforeBox.y)).toBeLessThanOrEqual(1);

      await expect
        .poll(
          async () =>
            (await page.locator(".kidung-reader-pane").boundingBox())!.width,
        )
        .toBeGreaterThan(paneBefore.width + 150);

      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth + 1,
          ),
        )
        .toBe(true);

      await page.reload();
      await expect(page.locator(".kidung-rail-toggle")).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.locator(".kidung-rail-toggle")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      await expect(rail).toHaveClass(/is-collapsed/);

      await page.locator(".kidung-rail-toggle").click();
      await expect(rail).not.toHaveClass(/is-collapsed/);
      await expect(page.locator(".kidung-rail-toggle")).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    });
  }

  test("keeps active high-numbered hymn visible in the rail and keeps focus anchored on toggle", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route(/^https:\/\//, (route) => route.abort());
    await page.goto("/GYSApp-Tauri/kidung/hymn-200?mode=lyrics");

    const rail = page.locator(".kidung-reader-rail");
    await expect(rail).toBeVisible({ timeout: 30_000 });
    const activeRow = rail.locator('.kidung-rail-row[aria-current="page"]');
    await expect(activeRow).toHaveCount(1);
    await expect(activeRow).toBeVisible();

    const toggleBtn = page.locator(".kidung-rail-toggle");
    await toggleBtn.focus();
    await toggleBtn.press("Enter");

    await expect(rail).toHaveClass(/is-collapsed/);
    await expect(toggleBtn).toBeVisible();
    await expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    await expect(toggleBtn).toBeFocused();

    await toggleBtn.press("Enter");
    await expect(rail).not.toHaveClass(/is-collapsed/);
    await expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    await expect(toggleBtn).toBeFocused();
  });
});
