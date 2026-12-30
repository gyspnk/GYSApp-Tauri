#!/usr/bin/env node
// Report class selectors that no source file mentions any more.
//
// The stylesheets here outlived several design rounds, and a renamed class
// leaves its rules behind where they can still leak generic properties
// (margin, display) onto whatever now carries that element. Grep cannot answer
// this: a class is alive when it appears *without* a leading dot in markup,
// and dead when it only ever appears as a CSS selector.
//
// Report only, on purpose: deleting a rule changes what the browser paints, so
// a human or an agent reads the list and removes rules in a reviewed commit.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join, relative } from "node:path";

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  "test-results",
  "playwright-report",
  ".git",
  ".turbo",
  ".typecheck",
  // Docs quote class names while describing old work; that is not a use.
  "docs",
]);

function isExcludedPath(relPath) {
  const normalized = relPath.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts.some((part) => SKIP_DIRS.has(part))) return true;
  if (parts[0] === "docs") return true;
  if (
    normalized.includes("/public/offline/") ||
    normalized.includes("/public/vendor/")
  )
    return true;
  return false;
}

const SOURCE_EXT = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".html",
  ".svg",
  ".json",
];

/** Class selectors declared by a stylesheet, comments stripped. */
export function classesInCss(css) {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new Set();
  for (const match of bare.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
    found.add(match[1]);
  }
  return found;
}

/** Every class name mentioned outside the stylesheets, as one blob. */
export function mentionsIn(files) {
  return files.map(({ text }) => text).join("\n");
}

/**
 * Which of `names` appear anywhere in `text`.
 *
 * Most alive selectors appear as whole identifier tokens, so an O(1) Set lookup
 * resolves the bulk of the list in one linear pass; only misses fall back to
 * `Buffer.indexOf` so substring semantics remain 100% identical.
 */
export function mentionedNames(text, names) {
  const tokens = new Set(text.match(/-?[_a-zA-Z][\w-]*/g) ?? []);
  const alive = new Set();
  const misses = [];
  for (const name of names) {
    if (tokens.has(name)) alive.add(name);
    else misses.push(name);
  }
  if (misses.length > 0) {
    const haystack = Buffer.from(text, "utf8");
    for (const name of misses) {
      if (haystack.indexOf(name) >= 0) alive.add(name);
    }
  }
  return alive;
}

/**
 * Prefixes that a template literal can complete at runtime.
 *
 * `className={`is-${color}`}` never spells `is-blue`, so a plain grep would
 * call those rules dead and delete colours that are still painted. Anything
 * whose name starts with a captured prefix stays alive.
 */
export function dynamicPrefixes(files) {
  const prefixes = new Set();
  for (const { text } of files) {
    for (const match of text.matchAll(/([A-Za-z][\w-]*?)-\$\{/g)) {
      prefixes.add(`${match[1]}-`);
    }
  }
  return prefixes;
}

async function walk(dir, out, root = dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        SKIP_DIRS.has(entry.name) ||
        isExcludedPath(relative(root, full) + "/")
      )
        continue;
      await walk(full, out, root);
      continue;
    }
    if (!isExcludedPath(relative(root, full))) out.push(full);
  }
  return out;
}

/**
 * Files git would check out. A scratch file that is gitignored must not be
 * able to hide a dead selector locally and then fail the same check in CI.
 */
export function trackedFiles(root) {
  try {
    const output = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const listed = output
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .map((path) => join(root, path));
    const usable = listed.filter(
      (path) => existsSync(path) && !isExcludedPath(relative(root, path)),
    );
    return usable.length > 0 ? usable : null;
  } catch {
    return null;
  }
}

/** Classes declared in CSS but mentioned in no other file. */
export async function deadClasses(root) {
  const paths = trackedFiles(root) ?? (await walk(root, []));
  const styles = paths.filter((path) => path.endsWith(".css"));
  const sources = paths.filter((path) =>
    SOURCE_EXT.some((extension) => path.endsWith(extension)),
  );
  const declared = new Map();
  const [cssEntries, sourcesWithText] = await Promise.all([
    Promise.all(
      styles.map(async (path) => ({
        rel: relative(root, path),
        css: await readFile(path, "utf8"),
      })),
    ),
    Promise.all(
      sources.map(async (path) => ({ text: await readFile(path, "utf8") })),
    ),
  ]);
  for (const { rel, css } of cssEntries) {
    for (const name of classesInCss(css)) {
      const files = declared.get(name) ?? new Set();
      files.add(rel);
      declared.set(name, files);
    }
  }
  const text = mentionsIn(sourcesWithText);
  const prefixes = dynamicPrefixes(sourcesWithText);
  const alive = mentionedNames(text, declared.keys());
  const prefixList = [...prefixes];
  return [...declared]
    .filter(([name]) => !alive.has(name))
    .filter(([name]) => !prefixList.some((prefix) => name.startsWith(prefix)))
    .map(([name, files]) => ({ name, files: [...files].sort() }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

// A plain string compare breaks as soon as the checkout path has a
// space, so compare resolved URLs.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = process.cwd();
  const dead = await deadClasses(root);
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(dead, null, 2)}\n`);
  } else if (dead.length === 0) {
    console.log("No dead class selectors.");
  } else {
    const byFile = new Map();
    for (const { name, files } of dead) {
      for (const file of files) {
        const names = byFile.get(file) ?? [];
        names.push(name);
        byFile.set(file, names);
      }
    }
    for (const file of [...byFile.keys()].sort()) {
      const names = byFile.get(file);
      console.log(`${file} (${names.length})`);
      for (const name of names) console.log(`  .${name}`);
    }
    console.log(`\n${dead.length} class selector(s) with no markup mention.`);
  }
  // `--check` fails the build so a renamed class cannot leave rules behind.
  if (process.argv.includes("--check") && dead.length > 0) process.exit(1);
}
