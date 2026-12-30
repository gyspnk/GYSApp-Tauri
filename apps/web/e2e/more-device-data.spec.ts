import { expect, test, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

// Settings groups open on first paint; a blind summary click closes them and
// hides their controls from the accessibility tree.
async function ensureSettingOpen(page: Page, setting: string) {
  const section = page.locator(
    `.more-setting-section[data-setting="${setting}"]`,
  );
  if ((await section.getAttribute("open")) === null)
    await section.locator("summary").click();
  await expect(section).toHaveAttribute("open", "");
}

test("reset is secondary, guarded, and cancel-safe", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("gys-test-reset-guard", "preserve-me");
  });

  await page.goto("/GYSApp-Tauri/lainnya");
  await ensureSettingOpen(page, "offline");

  const advanced = page.getByTestId("device-data-tools");
  await expect(advanced).toBeVisible();
  await expect(page.locator(".more-setting-section details")).toHaveCount(0);

  const reset = advanced.getByRole("button", { name: /hapus data aplikasi/i });
  await expect(reset).toBeVisible();

  await reset.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/hapus.*data.*perangkat/i);
  await dialog.getByRole("button", { name: /batal/i }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("gys-test-reset-guard")),
    )
    .toBe("preserve-me");

  await reset.click();
  await expect(dialog).toBeVisible();
  await dialog.locator(".confirm-dialog-confirm").click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("gys-test-reset-guard")),
    )
    .toBeNull();
});

test("device diagnostics expose recorded events and clear them", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "gys-diagnostics-v1",
      JSON.stringify([
        {
          id: "warn-1",
          level: "warn",
          scope: "egys.whatsapp.tracking.event",
          message: "reference matched but fields were incomplete",
          timestamp: "2026-10-30T04:10:00.000Z",
        },
        {
          id: "error-1",
          level: "error",
          scope: "egys.profile",
          message: "e-GYS profile failed: 500",
          timestamp: "2026-10-30T04:11:00.000Z",
        },
      ]),
    );
  });

  await page.goto("/GYSApp-Tauri/lainnya?section=about");
  await ensureSettingOpen(page, "about");
  const card = page.locator(".diagnostics-card");
  await expect(card).toBeVisible();

  // The app records its own events during boot, so assert the seeded scopes
  // rather than an exact row count.
  const rows = card.locator(".diagnostics-log li");
  const seededError = card.locator('[data-level="error"]', {
    hasText: "egys.profile",
  });
  const seededWarn = card.locator('[data-level="warn"]', {
    hasText: "fields were incomplete",
  });
  await expect(seededError).toHaveCount(1);
  await expect(seededWarn).toHaveCount(1);
  expect(await rows.count()).toBeGreaterThanOrEqual(2);

  await card.getByRole("button", { name: "Hapus catatan" }).click();
  await expect(rows).toHaveCount(0);
  await expect(card.getByText("Belum ada catatan.")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("gys-diagnostics-v1")))
    .toBe("[]");
});

test("the diagnostics card names the build that is actually running", async ({
  page,
}) => {
  // A stale tab looks identical to a fresh one; this line is what settles it.
  await page.goto("/GYSApp-Tauri/lainnya?section=about");
  await ensureSettingOpen(page, "about");
  const manifest = await page.evaluate(async () => {
    const response = await fetch("/GYSApp-Tauri/offline-shell-assets.json", {
      cache: "no-store",
    });
    return (await response.json()) as { buildId?: string };
  });
  const shown = page.locator(".diagnostics-build code");
  await expect(shown).toBeVisible();
  await expect(shown).toHaveText(manifest.buildId ?? "—");
});
