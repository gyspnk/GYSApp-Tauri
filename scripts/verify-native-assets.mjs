import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { assertNoBuildSourceAssets } from "./native-asset-boundary.mjs";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "apps/web/dist");
const tauriConfigPath = resolve(root, "apps/native/src-tauri/tauri.conf.json");
await assertNoBuildSourceAssets(dist);

const required = [
  "assets/soundfont/TimGM6mb.sf2",
  "assets/soundfont/LICENSE-GPL-2.txt",
  "assets/soundfont/README.txt",
  "offline/asset-manifest.json",
  "offline/pack-manifest.json",
  "offline/faith.json",
  "offline/sauh.json",
  "offline/suara-sejati.json",
  "offline/literature.json",
  "offline/hymn-catalog.json",
  "offline/hymn-metadata.json",
  "offline/music-lock.json",
  "offline/fork-hymnal-manifest.json",
  "offline/bible/manifest.json",
  "offline/bible/tb-reader.json",
  "vendor/midi-render-worker.js",
  "vendor/js-synthesizer/js-synthesizer.min.js",
  "vendor/js-synthesizer/libfluidsynth-2.4.6.js",
  "assets/gys-logo.png",
  "assets/gys-mark.svg",
];

try {
  const config = JSON.parse(await readFile(tauriConfigPath, "utf8"));
  if (config?.build?.frontendDist !== "../../web/dist") {
    throw new Error(
      `Tauri frontendDist must be ../../web/dist (found ${String(config?.build?.frontendDist)})`,
    );
  }
  const csp = String(config?.app?.security?.csp ?? "");
  const directives = new Map(
    csp.split(";").map((entry) => {
      const [name, ...sources] = entry.trim().split(/\s+/);
      return [name, sources];
    }),
  );
  for (const [directive, origin] of [
    ["connect-src", "https://tjc.org"],
    ["connect-src", "https://*.tjc.org"],
    ["connect-src", "https://raw.githubusercontent.com"],
    ["img-src", "https://tjcorguploads.s3.amazonaws.com"],
    ["style-src", "'self'"],
    ["font-src", "'self'"],
  ]) {
    if (!directives.get(directive)?.includes(origin))
      throw new Error(`Tauri CSP ${directive} must allow ${origin}`);
  }
  if (
    csp.includes("fonts.googleapis.com") ||
    csp.includes("fonts.gstatic.com")
  ) {
    throw new Error("Tauri CSP must not include unused Google Fonts origins");
  }
} catch (error) {
  throw new Error(`Unable to validate Tauri packaging boundary: ${error}`);
}

const provenance = JSON.parse(
  await readFile(
    resolve(root, "apps/web/src/assets/fonts/provenance.json"),
    "utf8",
  ),
);
const shell = JSON.parse(
  await readFile(resolve(dist, "offline-shell-assets.json"), "utf8"),
);
for (const font of provenance.fonts) {
  const basename = font.file.replace(/\.woff2$/, "");
  const emitted = shell.assets.filter(
    (path) =>
      path.startsWith(`assets/${basename}-`) &&
      /^[A-Za-z0-9_-]{8}\.woff2$/.test(
        path.slice(`assets/${basename}-`.length),
      ),
  );
  if (emitted.length !== 1)
    throw new Error(`Expected one packaged font: ${font.file}`);
  const bytes = await readFile(resolve(dist, emitted[0]));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== font.sha256 || bytes.length !== font.bytes)
    throw new Error(`Packaged font provenance mismatch: ${font.file}`);
  if (
    shell.integrity[emitted[0]] !==
    `sha256-${Buffer.from(digest, "hex").toString("base64")}`
  )
    throw new Error(`Offline font integrity mismatch: ${font.file}`);
  required.push(emitted[0]);
}

const soundfont = await readFile(
  resolve(dist, "assets/soundfont/TimGM6mb.sf2"),
);
if (
  soundfont.length !== 5994284 ||
  createHash("sha256").update(soundfont).digest("hex") !==
    "82475b91a76de15cb28a104707d3247ba932e228bada3f47bba63c6b31aaf7a1"
)
  throw new Error("Packaged TimGM6mb provenance mismatch");

let totalBytes = 0;
for (const relative of required) {
  const path = resolve(dist, relative);
  let file;
  try {
    file = await stat(path);
  } catch {
    throw new Error(`Native bundle is missing required asset: ${relative}`);
  }
  if (!file.isFile() || file.size === 0)
    throw new Error(`Native bundle asset is empty or not a file: ${relative}`);
  totalBytes += file.size;
}

console.log(
  `Native asset boundary verified: ${required.length} files, ${totalBytes} bytes of offline/core runtime assets`,
);

const faithManifest = JSON.parse(
  await readFile(resolve(dist, "assets/faith/manifest.json"), "utf8"),
);
if (faithManifest.files.length !== 10)
  throw new Error("Packaged faith PDFs are missing");
let localFaithPdfs = 0;
for (const item of faithManifest.files) {
  if (!/^[A-Za-z-]+\.pdf$/.test(item.file))
    throw new Error("Invalid packaged faith PDF path");
  if (typeof item.bytes !== "number" || item.bytes <= 0)
    throw new Error(`Invalid faith PDF byte size: ${item.file}`);
  if (!/^[0-9a-f]{64}$/.test(String(item.sha256 ?? "")))
    throw new Error(`Invalid faith PDF sha256: ${item.file}`);
  try {
    const bytes = await readFile(resolve(dist, "assets/faith", item.file));
    if (
      bytes.length !== item.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== item.sha256
    )
      throw new Error(`Packaged faith PDF mismatch: ${item.file}`);
    localFaithPdfs += 1;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      // Native slim builds stream Faith PDFs on-demand to save ~18.5 MB of APK size.
      continue;
    }
    throw error;
  }
}
console.log(
  `Faith manifest verified: ${faithManifest.files.length} entries (${localFaithPdfs} bundled locally, ${faithManifest.files.length - localFaithPdfs} on-demand)`,
);
