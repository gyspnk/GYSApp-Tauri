#!/usr/bin/env node
/**
 * Fast local feedback for a small change.
 *
 * Owner policy (10 Nov, creator mode): local runs are allowed when they are
 * faster than waiting for a hosted run, as long as the device is not
 * overloaded. This script is the cheap end of that range — Prettier on the
 * files you touched, the web typecheck, and only the unit files that cover
 * them. Everything heavier (full unit suite, browser contracts, visual, perf,
 * build) still belongs to GitHub Actions.
 *
 *   pnpm check:fast              # worktree changes against origin/main
 *   pnpm check:fast -- src/a.ts  # explicit paths
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORMATTED = /\.(?:[cm]?[jt]sx?|json|css|scss|html|md|ya?ml)$/;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

/** Which workspace package owns a path, so the check runs in the right one. */
export function ownerOf(file) {
  if (file.startsWith("apps/bff/")) return "@gys/bff";
  if (file.startsWith("apps/web/")) return "@gys/web";
  const workspace = /^packages\/([^/]+)\//.exec(file);
  return workspace ? `@gys/${workspace[1]}` : undefined;
}

export function collectChecks(files) {
  const changed = [
    ...new Set(files.filter(Boolean).map((file) => file.replace(/\\/g, "/"))),
  ].filter((file) => existsSync(file));
  const formatted = changed.filter((file) => FORMATTED.test(file));
  const sources = changed.filter(
    (file) => SOURCE.test(file) && !/\.test\.[cm]?[jt]sx?$/.test(file),
  );
  const tests = changed.filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
  for (const source of sources) {
    const stub = source.replace(SOURCE, ".test.ts");
    const sibling = posix.join(
      posix.dirname(source),
      `${baseName(source)}.test.ts`,
    );
    for (const candidate of [stub, sibling]) {
      if (candidate !== source && existsSync(candidate)) tests.push(candidate);
    }
  }
  // A scripts/*.mjs tool owns a sibling .test.mjs; without this the local check
  // stayed green on a broken CLI until CI ran test:scripts.
  for (const source of sources) {
    if (
      !(
        source.startsWith("scripts/") || source.startsWith("apps/web/scripts/")
      ) ||
      !source.endsWith(".mjs")
    )
      continue;
    const spec = source.replace(/\.mjs$/, ".test.mjs");
    if (spec !== source && existsSync(spec)) tests.push(spec);
  }
  // Four policy suites read every stylesheet rather than one module, so a plain
  // CSS edit has no sibling test to find. Run them whenever web CSS moves,
  // otherwise an off-scale radius only surfaces in CI (round 24 did exactly
  // that with a 20px panel corner).
  if (
    changed.some(
      (file) => file.startsWith("apps/web/src/") && file.endsWith(".css"),
    )
  ) {
    for (const policy of [
      "apps/web/src/radius-scale.test.ts",
      "apps/web/src/spacing-scale.test.ts",
      "apps/web/src/css-tokens.test.ts",
      "apps/web/src/editorial-palette.test.ts",
    ]) {
      if (existsSync(policy)) tests.push(policy);
    }
  }
  // The three locale files must stay in sync, and only i18n.test.ts says so.
  // Changing i18n-en.ts alone has no sibling test, so the key-set mismatch used
  // to wait for CI twice (rounds 4x). Pull the contract in with the locale.
  if (
    changed.some(
      (file) => file.startsWith("apps/web/src/i18n") && file.endsWith(".ts"),
    )
  ) {
    const contract = "apps/web/src/i18n.test.ts";
    if (existsSync(contract)) tests.push(contract);
  }
  // The documentation gate is the last thing CI checks and the easiest to forget
  // locally: a broken link or an unwritten round note fails there, not here.
  const docs = changed.some(
    (file) => file.startsWith("docs/") || file === "README.md",
  );
  const typechecks = [...new Set([...sources, ...tests].map(ownerOf))].filter(
    Boolean,
  );
  return { formatted, docs, sources, tests: [...new Set(tests)], typechecks };
}

function baseName(file) {
  return file.slice(file.lastIndexOf("/") + 1).replace(SOURCE, "");
}

function changedSince(since) {
  const out = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMR", since],
    { encoding: "utf8" },
  );
  // A brand-new file is not in that diff yet, and skipping it would mean the
  // check stays green on code that has never been compiled.
  const untracked = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard"],
    { encoding: "utf8" },
  );
  return [...out.split("\n"), ...untracked.split("\n")].filter(Boolean);
}

function runAsync(label, command, args, options = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("close", (code) => {
      resolve({
        label,
        ok: code === 0,
        ms: Date.now() - started,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function pnpmTask(label, args) {
  const cli = process.env.npm_execpath;
  if (cli && /[/\\]pnpm\.(?:cjs|mjs|js)$/i.test(cli)) {
    return runAsync(label, process.execPath, [cli, ...args]);
  }
  return runAsync(label, "pnpm", args, { shell: process.platform === "win32" });
}

export async function main(argv = process.argv.slice(2)) {
  let files;
  try {
    files = argv.length ? argv : changedSince("origin/main");
  } catch {
    process.stderr.write(
      "Cannot discover changed files against origin/main. Local check failed.\n",
    );
    process.exitCode = 1;
    return;
  }
  const { formatted, docs, sources, tests, typechecks } = collectChecks(files);
  if (!formatted.length && !docs && !sources.length && !tests.length) {
    process.stdout.write("Nothing changed against origin/main.\n");
    return;
  }
  const tasks = [];
  if (formatted.length) {
    try {
      const prettier = fileURLToPath(
        import.meta.resolve("prettier/bin/prettier.cjs"),
      );
      tasks.push(
        runAsync("format", process.execPath, [
          prettier,
          "--check",
          ...formatted,
        ]),
      );
    } catch (error) {
      process.stderr.write(
        `Cannot resolve the Prettier CLI: ${error.message}\n`,
      );
      process.exitCode = 1;
    }
  }
  if (typechecks.length) {
    tasks.push(
      pnpmTask("typecheck (tsc -b)", [
        "exec",
        "tsc",
        "-b",
        "--pretty",
        "false",
      ]),
    );
  }
  const nodeTests = tests.filter(
    (file) => !ownerOf(file) || /\.test\.mjs$/.test(file),
  );
  const byOwner = new Map();
  for (const file of tests) {
    const workspace = ownerOf(file);
    if (workspace && !/\.test\.mjs$/.test(file))
      byOwner.set(workspace, [...(byOwner.get(workspace) ?? []), file]);
  }
  if (nodeTests.length)
    tasks.push(
      runAsync("unit (scripts)", process.execPath, ["--test", ...nodeTests]),
    );
  if (docs)
    tasks.push(
      runAsync("docs", process.execPath, ["scripts/verify-documentation.mjs"]),
    );
  for (const [workspace, workspaceFiles] of byOwner) {
    tasks.push(
      pnpmTask(`unit (${workspace})`, [
        "--filter",
        workspace,
        "exec",
        "vitest",
        "run",
        ...workspaceFiles.map((file) =>
          posix.relative(
            workspaceFiles[0].split("/").slice(0, 2).join("/"),
            file,
          ),
        ),
      ]),
    );
  }
  const results = await Promise.all(tasks);
  for (const result of results) {
    process.stdout.write(`\n▸ ${result.label}\n${result.stdout}`);
    if (result.stderr) process.stderr.write(result.stderr);
    process.stdout.write(
      `  ${result.ok ? "ok" : "failed"} (${result.ms} ms)\n`,
    );
    if (!result.ok) process.exitCode = 1;
  }
  process.stdout.write(
    process.exitCode ? "\nLocal check failed.\n" : "\nLocal check clean.\n",
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
