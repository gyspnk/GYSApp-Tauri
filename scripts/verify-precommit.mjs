import { execFileSync } from "node:child_process";

function run(command, args, options = {}) {
  const windowsPnpm = process.platform === "win32" && command === "pnpm";
  const executable = windowsPnpm ? (process.env.ComSpec ?? "cmd.exe") : command;
  const executableArgs = windowsPnpm
    ? ["/d", "/s", "/c", "pnpm", ...args]
    : args;
  execFileSync(executable, executableArgs, { stdio: "inherit", ...options });
}

// Read the index rather than the working tree: partially staged files remain
// untouched, and committing a UI change never refreshes an upstream checkout.
const staged = execFileSync(
  "git",
  ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);
const rawUpstream = staged.filter((path) => path.startsWith(".tmp-egys-"));
if (rawUpstream.length) {
  throw new Error(
    `Raw e-GYS checkout files cannot be staged: ${rawUpstream.join(", ")}`,
  );
}

const formatted = staged.filter((path) =>
  /\.(?:[cm]?js|jsx|ts|tsx|json|css|scss|html|md|ya?ml)$/i.test(path),
);
if (formatted.length > 0) {
  const prettier = await import("prettier");
  const unformatted = [];
  for (const path of formatted) {
    const info = await prettier.getFileInfo(path, {
      ignorePath: ".prettierignore",
    });
    if (info.ignored || !info.inferredParser) continue;
    const input = execFileSync("git", ["show", `:${path}`], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const config = (await prettier.resolveConfig(path)) ?? {};
    const ok = await prettier.check(input, { ...config, filepath: path });
    if (!ok) unformatted.push(path);
  }
  if (unformatted.length > 0) {
    throw new Error(
      `Prettier formatting check failed for:\n${unformatted.map((file) => `  - ${file}`).join("\n")}\nRun: pnpm format`,
    );
  }
}

if (staged.some((path) => path.startsWith("docs/") || path === "README.md"))
  run("pnpm", ["verify:docs"]);

// A stylesheet can lose its last user without failing typecheck, and the
// hosted `verify` job only finds out minutes later (round 93 lost a full run to
// three orphan rules). `git ls-files` reads the index, so a newly staged
// component still counts as a user here.
if (staged.some((path) => path.endsWith(".css") && path.includes("apps/web/")))
  run("node", ["scripts/dead-css.mjs", "--check"]);
// Generated-asset provenance belongs to the hosted verify job: the policy keeps
// heavy checks off the device, and the script's guard refuses to run here.
