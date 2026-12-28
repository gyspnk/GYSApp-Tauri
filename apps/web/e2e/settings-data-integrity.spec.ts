import { expect, test, type Page } from "@playwright/test";

test.use({ serviceWorkers: "block" });

test("faith note list updates immediately after saving without a reload", async ({
  page,
}) => {
  await page.goto("/GYSApp-Tauri/iman");
  const summaryButton = page.getByRole("button", {
    name: "Buka catatan pokok iman 1",
    exact: true,
  });
  await summaryButton.click();
  const summary = page.getByRole("dialog", { name: "Pokok 1" });
  await expect(summary).toBeVisible();
  await summary.getByRole("button", { name: /Catatan pribadi/ }).click();
  const notes = page.getByRole("dialog", { name: "Catatan pokok iman" });
  await expect(notes).toBeVisible();
  await notes
    .getByRole("textbox")
    .fill("Refleksi yang harus langsung terlihat");
  await notes.getByRole("button", { name: "Simpan catatan" }).click();
  await expect(notes).toBeHidden();

  await summary.getByRole("button", { name: /Catatan pribadi/ }).click();
  await expect(notes.getByText("1 catatan", { exact: true })).toBeVisible();
  await expect(
    notes
      .locator(".bible-notes-list .bible-notes-item-open")
      .filter({ hasText: "Refleksi yang harus langsung terlihat" }),
  ).toHaveCount(1);
});

test("Cloud Sync settings open live Firestore sync with Google Sign-In and no manual backup controls", async ({
  page,
}) => {
  await page.goto("/GYSApp-Tauri/lainnya");
  await page
    .locator('.more-setting-section[data-setting="cloud-sync"] > summary')
    .click();
  const panel = page.getByRole("region", {
    name: "Sinkronisasi Cloud Langsung",
  });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Masuk dengan Google" }),
  ).toBeVisible();
  await expect(panel.getByLabel("Kata sandi backup")).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "Ekspor .gysbk" }),
  ).toHaveCount(0);
});

test("disabling the daily reminder removes the persisted reminder immediately", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("gys-reminder-time-v1", "20:00");
  });
  await page.goto("/GYSApp-Tauri/lainnya");
  await page
    .locator('.more-setting-section[data-setting="hymns"] > summary')
    .click();
  // The reminder is an inline card in the hymn category, not a disclosure
  // button or a landmark of its own.
  const panel = page.locator(".more-reminder-inline");
  await expect(panel.getByLabel("Waktu")).toHaveValue("20:00");
  await panel.getByRole("button", { name: "Nonaktifkan" }).click();

  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("gys-reminder-time-v1")),
    )
    .toBeNull();
});

async function prepareReminderClock(page: Page, time: string) {
  await page.clock.install({ time: new Date("2026-10-11T19:59:00Z") });
  await page.addInitScript((time) => {
    localStorage.setItem("gys-reminder-time-v1", time);
    Reflect.set(window, "__gysReminderNotifications", []);
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: class {
        static permission = "granted";
        static async requestPermission() {
          return "granted";
        }
        constructor(title: string) {
          Reflect.get(window, "__gysReminderNotifications").push(title);
        }
      },
    });
  }, time);
}

test("a saved daily reminder keeps running after leaving Settings", async ({
  page,
}) => {
  await prepareReminderClock(page, "20:00");
  await page.goto("/GYSApp-Tauri/lainnya");
  await expect(page.locator(".more-page")).toBeVisible();
  await page.locator('a.nav-item[href$="/bible"]').click();
  await expect(page.locator(".bible-reader")).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect
    .poll(() =>
      page.evaluate(() => Reflect.get(window, "__gysReminderNotifications")),
    )
    .toEqual(["Waktu teduh GYS"]);
});

test("editing an unsaved reminder time leaves the active schedule unchanged", async ({
  page,
}) => {
  await prepareReminderClock(page, "20:01");
  await page.goto("/GYSApp-Tauri/lainnya");
  await page.locator('[data-setting="hymns"] > summary').click();
  // The reminder is an inline card in the hymn category, not a disclosure
  // button or a landmark of its own.
  const panel = page.locator(".more-reminder-inline");
  await panel.getByLabel("Waktu").fill("20:00");
  await page.clock.fastForward(61_000);
  expect(
    await page.evaluate(() =>
      Reflect.get(window, "__gysReminderNotifications"),
    ),
  ).toEqual([]);
  await page.clock.fastForward(60_000);
  await expect
    .poll(() =>
      page.evaluate(() => Reflect.get(window, "__gysReminderNotifications")),
    )
    .toEqual(["Waktu teduh GYS"]);
});
