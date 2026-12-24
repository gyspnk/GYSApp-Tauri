import { expect, test } from "@playwright/test";

test("the centered dove flaps in place and fades when ready", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    document.addEventListener("transitionrun", (event) => {
      const splash = document.getElementById("boot-splash");
      if (
        !splash ||
        event.target !== splash ||
        event.propertyName !== "opacity"
      )
        return;
      const dove = splash.querySelector(".shell-startup-dove")!;
      const rect = dove.getBoundingClientRect();
      const motion = splash
        .getAnimations({ subtree: true })
        .filter((a) => a instanceof CSSAnimation)
        .map((a) => a.animationName);
      document.documentElement.dataset.testSplash = JSON.stringify({
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        motion,
        delay: getComputedStyle(splash).transitionDelay,
      });
    });
  });
  await page.goto("/GYSApp-Tauri/");
  await expect(page.locator("html")).toHaveAttribute("data-boot", "ready");
  await expect(page.locator("#boot-splash")).toHaveCount(0);
  const measured = JSON.parse(
    (await page.locator("html").getAttribute("data-test-splash")) ?? "null",
  );
  expect(measured).toMatchObject({ x: 195, y: 422, delay: "0s" });
  expect(
    measured.motion.filter((name: string) => name.startsWith("gys-")).sort(),
  ).toEqual(["gys-wing-far-flap", "gys-wing-near-flap"]);
});
