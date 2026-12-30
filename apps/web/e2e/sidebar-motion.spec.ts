import { expect, test } from "@playwright/test";

// The shell toggle animates a grid column, so every frame re-lays out the
// route behind it. Long tasks and slow frames are the honest signal for
// "smooth": both are measured here, on the heaviest route we ship.
test("sidebar collapse keeps frames short on a long route", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto("/GYSApp-Tauri/kidung");
  await expect(page.locator(".pujian-item").first()).toBeVisible({
    timeout: 30_000,
  });

  const toggle = page.getByRole("button", {
    name: /Ciutkan navigasi|Perluas navigasi/,
  });
  await expect(toggle).toBeVisible();

  // The loop must already be running when the toggle is clicked, and the click
  // runs in-page on the first warmed tick so Playwright's AXTree scan does not
  // stall compositor frames for 800-1300 ms with zero main-thread long tasks.
  const measure = async (label: string, clickToggle = false) =>
    page.evaluate(
      async ({ tag, shouldClick }) => {
        const longTasks: number[] = [];
        const frames: number[] = [];
        const longObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) longTasks.push(entry.duration);
        });
        longObserver.observe({ type: "longtask", buffered: false });
        let last = performance.now();
        let running = true;
        let warmed = false;
        const tick = () => {
          const now = performance.now();
          if (warmed) {
            frames.push(now - last);
          } else {
            warmed = true;
            if (shouldClick) {
              const button = document.querySelector<HTMLButtonElement>(
                ".sidebar-collapse-toggle",
              );
              if (!button) throw new Error("Sidebar collapse toggle not found");
              button.click();
            }
          }
          last = now;
          if (running) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        const started = performance.now();
        await new Promise<void>((resolve) => {
          const check = () => {
            const elapsed = performance.now() - started;
            if (elapsed >= 400 && (frames.length >= 8 || elapsed >= 1200)) {
              resolve();
              return;
            }
            setTimeout(check, 50);
          };
          setTimeout(check, 400);
        });
        running = false;
        longObserver.disconnect();
        const sorted = [...frames].sort((a, b) => a - b);
        const at = (p: number) =>
          sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ??
          0;
        return {
          tag,
          frames: frames.length,
          frameMedian: Math.round(at(0.5) * 10) / 10,
          frameP95: Math.round(at(0.95) * 10) / 10,
          frameMax: Math.round((sorted.at(-1) ?? 0) * 10) / 10,
          longTasks: longTasks.map((value) => Math.round(value)),
        };
      },
      { tag: label, shouldClick: clickToggle },
    );

  // A loaded runner can spend the whole baseline window in one long task (5
  // frames, 58 ms median measured on shard 4), so the baseline is sampled until
  // it has enough frames to mean anything.
  let collapseBaseline = await measure("baseline");
  for (
    let attempt = 0;
    attempt < 2 && collapseBaseline.frames < 8;
    attempt += 1
  )
    collapseBaseline = await measure("baseline");
  console.log(`[sidebar-motion] ${JSON.stringify(collapseBaseline)}`);
  // Record every class the shell takes during the toggle, so the sequencing
  // contract does not depend on how fast the runner is.
  await page.evaluate(() => {
    const shell = document.querySelector(".workspace");
    const seen: string[] = [];
    (window as unknown as { __sidebarClasses: string[] }).__sidebarClasses =
      seen;
    if (shell) {
      new MutationObserver(() => seen.push(shell.className)).observe(shell, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }
  });
  const collapsedSample = await measure("collapsed", true);
  await expect(page.locator(".workspace.is-sidebar-collapsed")).toHaveCount(1);
  // The labels must be out of the way while the column moves, then return.
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __sidebarClasses: string[] }).__sidebarClasses,
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /is-sidebar-animating.*is-sidebar-collapsed|is-sidebar-collapsed.*is-sidebar-animating/,
      ),
    ]),
  );
  console.log(`[sidebar-motion] ${JSON.stringify(collapsedSample)}`);
  const expandedSample = await measure("expanded", true);
  await expect(page.locator(".workspace.is-sidebar-collapsed")).toHaveCount(0);
  console.log(`[sidebar-motion] ${JSON.stringify(expandedSample)}`);

  // A single huge "frame" is the idle gap while the click travels over CDP,
  // not layout: it appears on the quiet baseline too (222 ms measured before
  // the rail moved) and leaves no long task behind. The honest signals are the
  // median frame and whether animating adds long tasks at all — and both are
  // judged against the baseline measured on the same runner, because a busy
  // shard produces 50-80 ms long tasks from work the animation never caused.
  const budget = Math.max(32, collapseBaseline.frameMedian * 1.5);
  for (const sample of [collapsedSample, expandedSample]) {
    expect(sample.frameMedian).toBeLessThan(budget);
  }
  const longTaskTotal = (sample: { longTasks: number[] }) =>
    sample.longTasks.reduce((sum, value) => sum + value, 0);
  for (const sample of [collapsedSample, expandedSample]) {
    expect(sample.longTasks.length).toBeLessThanOrEqual(
      collapseBaseline.longTasks.length + 2,
    );
    // The animation may not add a quarter second of blocked main thread.
    expect(
      longTaskTotal(sample) - longTaskTotal(collapseBaseline),
    ).toBeLessThan(250);
  }
});
