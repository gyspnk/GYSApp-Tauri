import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  estimateWeight,
  listSpecFiles,
  planShards,
} from "./e2e-shard-plan.mjs";

const cli = fileURLToPath(new URL("./e2e-shard-plan.mjs", import.meta.url));

test("planShards covers every spec exactly once across 4 shards", () => {
  const files = listSpecFiles();
  assert.ok(files.length > 50, `Expected >50 specs, got ${files.length}`);
  const { shards, totals } = planShards(files, 4);
  assert.equal(shards.length, 4);
  assert.equal(totals.length, 4);

  const flat = shards.flat();
  assert.equal(flat.length, files.length, "no specs dropped or duplicated");
  assert.deepEqual([...flat].sort(), [...files].sort());
});

test("planShards balances heavy specs across different shards", () => {
  const { shards, totals } = planShards(
    [
      "shell-a11y.spec.ts",
      "visual-consistency-matrix.spec.ts",
      "appearance-preferences.spec.ts",
      "kidung-usability.spec.ts",
      "a.spec.ts",
      "b.spec.ts",
      "c.spec.ts",
      "d.spec.ts",
    ],
    4,
  );
  // The four heaviest specs must land on four distinct shards.
  const heavy = new Set([
    "shell-a11y.spec.ts",
    "visual-consistency-matrix.spec.ts",
    "appearance-preferences.spec.ts",
    "kidung-usability.spec.ts",
  ]);
  for (const shard of shards) {
    assert.equal(shard.filter((file) => heavy.has(file)).length, 1);
  }
  const max = Math.max(...totals);
  const min = Math.min(...totals);
  assert.ok(max - min <= 50, `imbalanced totals: ${totals.join(", ")}`);
});

test("estimateWeight gives higher weight to axe and PDF specs than tiny specs", () => {
  const tiny = estimateWeight("tiny.spec.ts", 'test("a", () => {});');
  const axePdf = estimateWeight(
    "heavy.spec.ts",
    'import AxeBuilder from "@axe-core/playwright"; preparePinnedReaderAssets(page); test("a", () => {}); test("b", () => {});',
  );
  assert.ok(axePdf > tiny);
});

test("CLI outputs disjoint union of all repo E2E specs across 4 shards", () => {
  const expected = listSpecFiles().map((file) => `e2e/${file}`);
  const seen = [];
  for (let index = 1; index <= 4; index += 1) {
    const result = spawnSync(
      process.execPath,
      [cli, `--shard-index=${index}`, "--shard-total=4"],
      { encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    assert.ok(lines.length > 0, `shard ${index} should not be empty`);
    seen.push(...lines);
  }
  assert.equal(seen.length, expected.length);
  assert.deepEqual([...seen].sort(), [...expected].sort());
});

test("CLI fails loudly on invalid shard index", () => {
  const result = spawnSync(
    process.execPath,
    [cli, "--shard-index=5", "--shard-total=4"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--shard-index/);
});
