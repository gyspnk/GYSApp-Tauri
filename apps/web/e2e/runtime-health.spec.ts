import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("production shell has no uncaught runtime error when PWA registration is reduced", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const registrationWarnings: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "warning" &&
      /GYS service worker registration unavailable/i.test(message.text())
    ) {
      registrationWarnings.push(message.text());
    }
  });

  await page.goto("/GYSApp-Tauri/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Beranda" })).toBeVisible({
    timeout: 15_000,
  });
  await page.waitForTimeout(500);

  expect(pageErrors).toEqual([]);
  expect(registrationWarnings).toEqual([]);
});

test("PWA metadata serves its favicon and a valid square mark without browser warnings", async ({
  page,
}) => {
  const metadataWarnings: string[] = [];
  page.on("console", (message) => {
    if (
      (message.type() === "warning" || message.type() === "error") &&
      /favicon|\bManifest:|webmanifest|manifest\.webmanifest|(?:invalid|failed|load|square).*icon/i.test(
        message.text(),
      )
    ) {
      metadataWarnings.push(message.text());
    }
  });

  await page.goto("/GYSApp-Tauri/", { waitUntil: "domcontentloaded" });
  const iconLink = page.locator('link[rel="icon"]');
  await expect(iconLink).toHaveAttribute("href", /assets\/gys-mark\.svg$/);
  const iconHref = await iconLink.getAttribute("href");
  const icon = await page.request.get(
    new URL(iconHref!, page.url()).toString(),
  );
  expect(icon.ok()).toBe(true);

  const manifestLink = page.locator('link[rel="manifest"]');
  await expect(manifestLink).toHaveAttribute("href", /manifest\.webmanifest$/);
  const manifestHref = await manifestLink.getAttribute("href");
  expect(manifestHref).toBeTruthy();
  const manifestResponse = await page.request.get(
    new URL(manifestHref!, page.url()).toString(),
  );
  expect(manifestResponse.ok()).toBe(true);
  const manifest = (await manifestResponse.json()) as {
    icons?: Array<{ src?: string; sizes?: string; type?: string }>;
  };
  expect(manifest.icons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        src: expect.stringMatching(/assets\/gys-mark\.svg$/),
        sizes: "any",
        type: "image/svg+xml",
      }),
    ]),
  );
  const serviceWorkerResponse = await page.request.get(
    new URL("sw.js", page.url()).toString(),
  );
  expect(serviceWorkerResponse.ok()).toBe(true);
  const serviceWorker = await serviceWorkerResponse.text();
  expect(serviceWorker).toContain("gysapp-shell-v25");
  expect(serviceWorker).not.toContain("distributed-hymn-catalog");
  expect(serviceWorker).toContain("MAX_REMOTE_MEDIA_ENTRIES = 96");
  if (process.env.GYS_E2E_DEV !== "1") {
    const buildAssetsResponse = await page.request.get(
      new URL("offline-shell-assets.json", page.url()).toString(),
    );
    expect(buildAssetsResponse.ok()).toBe(true);
    const buildAssets = await buildAssetsResponse.json();
    expect(buildAssets.version).toBe(1);
    expect(buildAssets.buildId).toMatch(/^[a-f0-9]{16}$/);
    expect(serviceWorker).toContain(`gysapp-shell-v25-${buildAssets.buildId}`);
    expect(Object.keys(buildAssets.integrity).sort()).toEqual(
      [...buildAssets.assets].sort(),
    );
    expect(
      buildAssets.assets.filter((path: string) => path.endsWith(".woff2")),
    ).toHaveLength(4);
    for (const digest of Object.values(buildAssets.integrity))
      expect(digest).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
    expect(buildAssets.assets).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^assets\/kidung-settings-page-.*\.js$/),
        expect.stringMatching(/^assets\/kidung-playlist-page-.*\.js$/),
      ]),
    );
  }
  expect(metadataWarnings).toEqual([]);
});

test("deep routes keep PWA metadata rooted at the Pages base path", async ({
  page,
}) => {
  const metadataErrors: string[] = [];
  page.on("console", (message) => {
    if (
      (message.type() === "warning" || message.type() === "error") &&
      /favicon|\bManifest:|webmanifest|manifest\.webmanifest|(?:invalid|failed|load|square).*icon/i.test(
        message.text(),
      )
    ) {
      metadataErrors.push(message.text());
    }
  });

  await page.goto("/GYSApp-Tauri/kidung/hymn-508", {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.getByRole("heading", { name: "Sauh Jiwa Kita" }),
  ).toBeVisible({ timeout: 20_000 });

  const iconHref = await page.locator('link[rel="icon"]').getAttribute("href");
  expect(iconHref).toMatch(/^\/GYSApp-Tauri\/assets\/gys-mark\.svg$/);
  expect(
    (await page.request.get(new URL(iconHref!, page.url()).toString())).ok(),
  ).toBe(true);

  const manifestHref = await page
    .locator('link[rel="manifest"]')
    .getAttribute("href");
  expect(manifestHref).toBe("/GYSApp-Tauri/manifest.webmanifest");
  expect(
    (
      await page.request.get(new URL(manifestHref!, page.url()).toString())
    ).ok(),
  ).toBe(true);
  expect(metadataErrors).toEqual([]);
});

test.describe("service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("installs the shell worker and keeps a precache", async ({ page }) => {
    test.slow();
    await page.goto("/GYSApp-Tauri/", { waitUntil: "load" });
    await page.waitForFunction(
      async () => {
        const registrations = await navigator.serviceWorker.getRegistrations();
        return registrations.some(
          (registration) => registration.active?.state === "activated",
        );
      },
      undefined,
      { timeout: 40_000 },
    );

    const shellCaches = await page.evaluate(async () =>
      (await caches.keys()).filter((key) => key.startsWith("gysapp-shell-")),
    );
    expect(shellCaches.length).toBeGreaterThan(0);
  });
});
