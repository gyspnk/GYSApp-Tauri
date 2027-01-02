#!/usr/bin/env node
/**
 * Duration-balanced LPT shard planner for Playwright E2E specs.
 *
 * Playwright's built-in `--shard` splits by test index in discovery order,
 * which leaves heavy suites (axe audits, visual matrices, PDF rendering,
 * multi-theme sweeps) clustered on a single shard. This planner partitions all
 * `apps/web/e2e/*.spec.ts` files with Longest Processing Time first so every
 * spec runs exactly once across the shards while balancing wall time.
 *
 *   node scripts/e2e-shard-plan.mjs --shard-index=1 --shard-total=4
 *   node scripts/e2e-shard-plan.mjs --json --shard-total=4
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_E2E_DIR = resolve(process.cwd(), "apps/web/e2e");

/** Known heavy specs measured from hosted 2-core CI runs (relative seconds). */
export const KNOWN_WEIGHTS = Object.freeze({
  "kidung-usability.spec.ts": 170,
  "smoke.spec.ts": 130,
  "visual-consistency-matrix.spec.ts": 120,
  "appearance-preferences.spec.ts": 115,
  "accessibility.spec.ts": 110,
  "shell-a11y.spec.ts": 90,
  "pdf-gestures.spec.ts": 90,
  "responsive-layout-matrix.spec.ts": 85,
  "navigation-layout.spec.ts": 75,
  "bible-a11y.spec.ts": 70,
  "faith-a11y.spec.ts": 65,
  "literature-a11y.spec.ts": 65,
  "kidung-a11y.spec.ts": 65,
  "score-a11y.spec.ts": 60,
  "pdf-reader-efficiency.spec.ts": 60,
  "pdf-shared-viewer.spec.ts": 55,
  "kidung-pdf-density.spec.ts": 55,
  "direct-manipulation.spec.ts": 50,
  "egys-v1.spec.ts": 95,
  "kidung-control-sync.spec.ts": 50,
  "midi-control-unification.spec.ts": 50,
  "media-load.spec.ts": 45,
  "page-titles.spec.ts": 30,
  "roadmap-ui-matrix.spec.ts": 45,
  "ui-polish.spec.ts": 75,
  "ui-session-refinement.spec.ts": 55,
  "visual.spec.ts": 70,
  "visual-reading.spec.ts": 40,
  "kidung-offline.spec.ts": 38,
  "literature-offline.spec.ts": 35,
  "distributed-assets-offline.spec.ts": 35,
  "service-worker-upgrade.spec.ts": 35,
  "runtime-performance-baseline.spec.ts": 70,
  "performance.spec.ts": 30,
  "kidung-style-behavior.spec.ts": 30,
  "kidung-rail-collapse.spec.ts": 25,
  "kidung-reader-picker.spec.ts": 45,
  "kidung-section-navigation.spec.ts": 35,
  "media-dock.spec.ts": 65,
  "bible-annotations.spec.ts": 40,
  "midi-player-design.spec.ts": 60,
  "kidung-compact-motion.spec.ts": 55,
  "kidung-density.spec.ts": 40,
  "editorial-ui.spec.ts": 45,
});

/** List every top-level `*.spec.ts` file under `e2eDir`, sorted stably. */
export function listSpecFiles(e2eDir = DEFAULT_E2E_DIR) {
  return readdirSync(e2eDir)
    .filter((entry) => entry.endsWith(".spec.ts"))
    .sort((a, b) => a.localeCompare(b));
}

/** Estimate spec duration in seconds when not listed in KNOWN_WEIGHTS. */
export function estimateWeight(fileName, content = "") {
  if (Object.hasOwn(KNOWN_WEIGHTS, fileName)) {
    return KNOWN_WEIGHTS[fileName];
  }
  const tests = (content.match(/\btest(?:\.(?:only|skip|fixme))?\s*\(/g) ?? [])
    .length;
  const usesAxe = /AxeBuilder/.test(content) ? 20 : 0;
  const usesPdf =
    /preparePinnedReaderAssets|mode=pdf|hymn-partitur-toggle/.test(content)
      ? 12
      : 0;
  const usesSw = /serviceWorkers:\s*["']allow["']/.test(content) ? 10 : 0;
  const sizeWeight = Math.ceil(content.length / 4000);
  const rawWeight = Math.max(
    4,
    tests * 3 + usesAxe + usesPdf + usesSw + sizeWeight,
  );
  return /\bfor\s*\(\s*const\b/.test(content)
    ? Math.ceil(rawWeight * 1.5)
    : rawWeight;
}

/**
 * Partition `specs` into `shardTotal` bins via LPT greedy assignment.
 * Guarantees every entry in `specs` appears in exactly one shard.
 */
export function planShards(specs, shardTotal, weightOf = estimateWeight) {
  if (!Number.isInteger(shardTotal) || shardTotal < 1) {
    throw new Error(`Invalid shard total: ${shardTotal}`);
  }
  const unique = [...new Set(specs)];
  const weighted = unique
    .map((spec) => ({ spec, weight: Math.max(1, Number(weightOf(spec)) || 1) }))
    .sort((a, b) => b.weight - a.weight || a.spec.localeCompare(b.spec));

  const shards = Array.from({ length: shardTotal }, () => []);
  const totals = new Array(shardTotal).fill(0);

  for (const item of weighted) {
    let best = 0;
    for (let i = 1; i < shardTotal; i += 1) {
      if (totals[i] < totals[best]) best = i;
    }
    shards[best].push(item.spec);
    totals[best] += item.weight;
  }

  for (const shard of shards) {
    shard.sort((a, b) => a.localeCompare(b));
  }
  return { shards, totals };
}

function parseArgs(argv) {
  let shardIndex;
  let shardTotal;
  let e2eDir = DEFAULT_E2E_DIR;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("--shard-index=")) {
      shardIndex = Number(arg.slice("--shard-index=".length));
    } else if (arg === "--shard-index") {
      shardIndex = Number(argv[++i]);
    } else if (arg.startsWith("--shard-total=")) {
      shardTotal = Number(arg.slice("--shard-total=".length));
    } else if (arg === "--shard-total") {
      shardTotal = Number(argv[++i]);
    } else if (arg.startsWith("--dir=")) {
      e2eDir = resolve(arg.slice("--dir=".length));
    } else if (arg === "--dir") {
      e2eDir = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { shardIndex, shardTotal, e2eDir, json };
}

export function main(argv = process.argv.slice(2)) {
  const { shardIndex, shardTotal, e2eDir, json } = parseArgs(argv);
  if (!Number.isInteger(shardTotal) || shardTotal < 1) {
    throw new Error("--shard-total must be a positive integer");
  }
  const files = listSpecFiles(e2eDir);
  if (files.length === 0) {
    throw new Error(`No *.spec.ts files found in ${e2eDir}`);
  }
  const contents = new Map(
    files.map((file) => [file, readFileSync(join(e2eDir, file), "utf8")]),
  );
  const { shards, totals } = planShards(files, shardTotal, (file) =>
    estimateWeight(file, contents.get(file) ?? ""),
  );
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ shardTotal, specCount: files.length, totals, shards }, null, 2)}\n`,
    );
    return;
  }
  if (
    !Number.isInteger(shardIndex) ||
    shardIndex < 1 ||
    shardIndex > shardTotal
  ) {
    throw new Error(`--shard-index must be between 1 and ${shardTotal}`);
  }
  const selected = shards[shardIndex - 1].map((file) => `e2e/${file}`);
  process.stdout.write(`${selected.join("\n")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
