import test from "node:test";
import assert from "node:assert/strict";
import {
  collectChangedFiles,
  resolveSelectiveTestArgs,
} from "./test-e2e-selective-core.mjs";

function fakeExec(outputs, commands) {
  return (command) => {
    commands.push(command);
    if (Object.hasOwn(outputs, command)) return outputs[command];
    throw new Error(`unexpected command: ${command}`);
  };
}

test("explicit PR base and head refs use a clean-checkout git range", () => {
  const commands = [];
  const changed = collectChangedFiles({
    rootDir: "/repo",
    env: {
      GYS_E2E_BASE: "base-sha",
      GYS_E2E_HEAD: "head-sha",
    },
    execSyncImpl: fakeExec(
      {
        "git diff --name-only base-sha...head-sha":
          "apps/web/src/bible.tsx\napps/web/e2e/accessibility.spec.ts\n",
      },
      commands,
    ),
  });

  assert.deepEqual(changed, [
    "apps/web/src/bible.tsx",
    "apps/web/e2e/accessibility.spec.ts",
  ]);
  assert.deepEqual(commands, ["git diff --name-only base-sha...head-sha"]);
});

test("local mode still combines working-tree and HEAD changes", () => {
  const commands = [];
  const changed = collectChangedFiles({
    rootDir: "/repo",
    env: {},
    execSyncImpl: fakeExec(
      {
        "git status --porcelain -uall":
          " M apps/web/src/App.tsx\n?? apps/web/src/new-file.ts\n",
        "git diff --name-only HEAD": "apps/web/src/styles.css\n",
      },
      commands,
    ),
  });

  assert.deepEqual(changed.sort(), [
    "apps/web/src/App.tsx",
    "apps/web/src/new-file.ts",
    "apps/web/src/styles.css",
  ]);
  assert.deepEqual(commands, [
    "git status --porcelain -uall",
    "git diff --name-only HEAD",
  ]);
});

test("a partial PR range falls back to local detection instead of guessing", () => {
  const commands = [];
  collectChangedFiles({
    rootDir: "/repo",
    env: { GYS_E2E_BASE: "base-only" },
    execSyncImpl: fakeExec(
      {
        "git status --porcelain -uall": "",
        "git diff --name-only HEAD": "",
      },
      commands,
    ),
  });

  assert.deepEqual(commands, [
    "git status --porcelain -uall",
    "git diff --name-only HEAD",
  ]);
});

test("an edited spec always runs, even without layout files", () => {
  const plan = resolveSelectiveTestArgs(
    [
      "apps/web/e2e/accessibility.spec.ts",
      "apps/web/scripts/ui-screenshots.mjs",
    ],
    [],
  );
  assert.ok(
    plan.args.includes("e2e/accessibility.spec.ts"),
    plan.args.join(" "),
  );
  assert.ok(!plan.args.includes("e2e/smoke.spec.ts"), plan.args.join(" "));
});

test("Bible render modules include annotation migration and visual contracts without title filtering", () => {
  for (const module of [
    "bible.tsx",
    "bible-chapter.tsx",
    "bible-verse-text.tsx",
  ]) {
    const result = resolveSelectiveTestArgs([`apps/web/src/${module}`], []);
    for (const spec of [
      "bible-annotations",
      "reader-data-loading",
      "bible-multi-select",
      "bible-picker-mobile",
    ]) {
      assert.ok(
        result.args.includes(`e2e/${spec}.spec.ts`),
        `${module}: ${spec}`,
      );
    }
    // Layout sweeps and baselines belong to the nightly full run; a feature
    // edit pays for its own contracts, not for every route at every width.
    for (const spec of ["navigation-layout", "accessibility", "smoke"]) {
      assert.ok(
        !result.args.includes(`e2e/${spec}.spec.ts`),
        `${module}: ${spec} waits for the nightly run`,
      );
    }
    assert.ok(
      !result.args.includes("e2e/visual.spec.ts"),
      `${module}: visual baselines stay on the nightly run`,
    );
    assert.ok(
      !result.args.includes("-g"),
      `${module}: include untitled legacy migration`,
    );
  }
});

test("unknown shared code broadens coverage even beside a known feature", () => {
  for (const path of [
    "apps/web/src/service-worker-updates.ts",
    "apps/web/src/snapshot-selector.ts",
    "packages/domain/src/cache.ts",
    "apps/web/public/sw.js",
    "pnpm-lock.yaml",
  ]) {
    const result = resolveSelectiveTestArgs(
      ["apps/web/src/bible.tsx", path],
      ["--retries=0"],
    );
    assert.deepEqual(
      result.args,
      [
        "e2e/smoke.spec.ts",
        "e2e/settings-data-integrity.spec.ts",
        "e2e/more-section-deeplink.spec.ts",
        "e2e/more-device-data.spec.ts",
        "e2e/account-menu.spec.ts",
        "e2e/egys-v1.spec.ts",
        "e2e/route-announcement.spec.ts",
        "--retries=0",
      ],
      path,
    );
    assert.match(result.description, /Core browser tier/);
  }
});

test("extracted Bible and hymn payload modules retain migration and loading contracts", () => {
  for (const path of [
    "bible-notes-popup.tsx",
    "bible-search-panel.tsx",
    "bible-reader-storage.ts",
  ]) {
    const plan = resolveSelectiveTestArgs([`apps/web/src/${path}`], []);
    assert.ok(plan.args.includes("e2e/bible-annotations.spec.ts"));
    assert.ok(plan.args.includes("e2e/reader-data-loading.spec.ts"));
    assert.ok(!plan.args.includes("-g"));
  }
  const plan = resolveSelectiveTestArgs(["apps/web/src/hymn-payloads.ts"], []);
  assert.ok(plan.args.includes("e2e/kidung-offline.spec.ts"));
  assert.ok(plan.args.includes("e2e/reader-data-loading.spec.ts"));
});

test("PDF-only edits select rendering and reader regressions without the global matrix", () => {
  const selection = resolveSelectiveTestArgs(["apps/web/src/pdf.tsx"], []);
  assert.ok(selection.args.includes("e2e/pdf-reader-efficiency.spec.ts"));
  assert.ok(selection.args.includes("e2e/kidung-pdf-density.spec.ts"));
  assert.ok(selection.args.includes("e2e/media-load.spec.ts"));
  assert.ok(!selection.args.includes("e2e/roadmap-ui-matrix.spec.ts"));
});

test("a Playwright config does not downgrade a design change to the core tier", () => {
  const plan = resolveSelectiveTestArgs(
    [
      "apps/web/playwright.ci.config.ts",
      "apps/web/src/styles/01-foundations-and-layout.css",
    ],
    [],
  );
  assert.ok(plan.args.includes("e2e/roadmap-ui-matrix.spec.ts"));
  assert.ok(plan.args.includes("e2e/responsive-layout-matrix.spec.ts"));
  assert.doesNotMatch(plan.description, /unclassified shared/);
});

test("a numbered stylesheet keeps the cross-screen sweeps", () => {
  const plan = resolveSelectiveTestArgs(
    ["apps/web/src/styles/01-foundations-and-layout.css"],
    [],
  );
  assert.ok(plan.args.includes("e2e/roadmap-ui-matrix.spec.ts"));
  assert.ok(plan.args.includes("e2e/responsive-layout-matrix.spec.ts"));
  assert.ok(plan.args.includes("e2e/accessibility.spec.ts"));
  assert.doesNotMatch(plan.description, /unclassified shared/);
});

test("explicitly changed specs survive the unclassified core fallback", () => {
  const plan = resolveSelectiveTestArgs(
    [
      "apps/web/src/startup-order.ts",
      "apps/web/e2e/welcome.spec.ts",
      "apps/web/e2e/kidung-catalogue-entrance.spec.ts",
      "apps/web/e2e/smoke.spec.ts",
    ],
    ["--retries=0"],
  );
  assert.match(plan.description, /Core browser tier/);
  // Core tier first, edited specs appended once (smoke is already core).
  assert.deepEqual(plan.args, [
    "e2e/smoke.spec.ts",
    "e2e/settings-data-integrity.spec.ts",
    "e2e/more-section-deeplink.spec.ts",
    "e2e/more-device-data.spec.ts",
    "e2e/account-menu.spec.ts",
    "e2e/egys-v1.spec.ts",
    "e2e/route-announcement.spec.ts",
    "e2e/welcome.spec.ts",
    "e2e/kidung-catalogue-entrance.spec.ts",
    "--retries=0",
  ]);
});

test("the unclassified fallback stays bounded without an edited spec", () => {
  const plan = resolveSelectiveTestArgs(["apps/web/src/startup-order.ts"], []);
  assert.match(plan.description, /Core browser tier/);
  assert.equal(
    plan.args.filter((arg) => arg.endsWith(".spec.ts")).length,
    7,
    plan.args.join(" "),
  );
  assert.ok(!plan.args.includes("e2e/accessibility.spec.ts"));
});

test("a reported path cannot smuggle a spec outside e2e into the fallback", () => {
  const plan = resolveSelectiveTestArgs(
    [
      "apps/web/src/startup-order.ts",
      "apps/web/e2e/../src/welcome.spec.ts",
      "apps/web/e2e/fixtures.ts",
    ],
    [],
  );
  assert.ok(!plan.args.some((arg) => arg.includes("..")), plan.args.join(" "));
  assert.ok(!plan.args.includes("e2e/fixtures.ts"));
  assert.ok(!plan.args.includes("e2e/welcome.spec.ts"));
});

test("recovery cards keep their own contracts on literature and kidung edits", () => {
  const literature = resolveSelectiveTestArgs(
    ["apps/web/src/literature.tsx"],
    [],
  );
  assert.ok(literature.args.includes("e2e/literature-recovery.spec.ts"));
  assert.ok(literature.args.includes("e2e/literature-loading.spec.ts"));

  const kidung = resolveSelectiveTestArgs(["apps/web/src/kidung.tsx"], []);
  assert.ok(kidung.args.includes("e2e/kidung-catalog-error.spec.ts"));
  assert.ok(kidung.args.includes("e2e/kidung-hymn-alias.spec.ts"));

  const suara = resolveSelectiveTestArgs(
    ["apps/web/src/online-content.tsx"],
    [],
  );
  assert.ok(suara.args.includes("e2e/suara-recovery.spec.ts"));
});

test("App and Welcome source edits keep onboarding contracts in both selector paths", () => {
  const welcomeOnly = resolveSelectiveTestArgs(
    ["apps/web/src/welcome.tsx"],
    [],
  );
  assert.deepEqual(welcomeOnly.args, ["e2e/welcome.spec.ts"]);
  assert.doesNotMatch(welcomeOnly.description, /Core browser tier/);
  assert.ok(!welcomeOnly.args.includes("-g"));

  const appOnly = resolveSelectiveTestArgs(["apps/web/src/App.tsx"], []);
  assert.ok(appOnly.args.includes("e2e/welcome.spec.ts"));
  assert.ok(appOnly.args.includes("e2e/smoke.spec.ts"));

  const combined = resolveSelectiveTestArgs(
    ["apps/web/src/App.tsx", "apps/web/src/welcome.tsx"],
    [],
  );
  assert.ok(combined.args.includes("e2e/welcome.spec.ts"));

  for (const source of ["apps/web/src/welcome.tsx", "apps/web/src/App.tsx"]) {
    const mixed = resolveSelectiveTestArgs(
      ["apps/web/src/startup-order.ts", source],
      ["--retries=0"],
    );
    assert.match(mixed.description, /Core browser tier/);
    assert.ok(mixed.args.includes("e2e/welcome.spec.ts"), source);
    assert.deepEqual(mixed.args, [
      "e2e/smoke.spec.ts",
      "e2e/settings-data-integrity.spec.ts",
      "e2e/more-section-deeplink.spec.ts",
      "e2e/more-device-data.spec.ts",
      "e2e/account-menu.spec.ts",
      "e2e/egys-v1.spec.ts",
      "e2e/route-announcement.spec.ts",
      "e2e/welcome.spec.ts",
      "--retries=0",
    ]);
  }
});

test("decoupled auth, settings, home, media, motion, and platform modules route explicitly", () => {
  const cases = [
    ["apps/web/src/egys-cache.ts", "e2e/egys-v1.spec.ts"],
    ["apps/web/src/egys-whatsapp.tsx", "e2e/account-menu.spec.ts"],
    ["apps/web/src/cloud-sync.ts", "e2e/settings-data-integrity.spec.ts"],
    ["apps/web/src/home.tsx", "e2e/home-resilience.spec.ts"],
    ["apps/web/src/media-surface.tsx", "e2e/media-dock.spec.ts"],
    ["apps/web/src/control-motion.ts", "e2e/kidung-compact-motion.spec.ts"],
    ["apps/web/src/tauri-detect.ts", "e2e/native-shell-startup.spec.ts"],
  ];
  for (const [file, expected] of cases) {
    const plan = resolveSelectiveTestArgs([file], []);
    assert.doesNotMatch(plan.description, /Core browser tier/, file);
    assert.ok(
      plan.args.includes(expected),
      `${file} -> ${plan.args.join(" ")}`,
    );
  }
});
