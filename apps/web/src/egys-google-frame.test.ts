import { describe, expect, it } from "vitest";
// @ts-expect-error Vitest uses Node file IO; application types target the browser.
import { readFileSync } from "node:fs";

// Google Identity Services paints its own control inside `.egys-google-button`.
// Stretching that control to the frame (`width/height: 100%`, `padding: 0`)
// collapsed it to one 18 px text line and let the rest of its chrome paint
// over the neighbouring WhatsApp and Apple buttons — the overlap a signed-in
// visitor saw as "the layout is broken". Google must size itself; the frame
// only clips it.
const CSS = readFileSync(
  new URL("./styles/02-bible-and-settings.css", import.meta.url),
  "utf8",
);
const OVERRIDE_CSS = readFileSync(
  new URL("./styles.css", import.meta.url),
  "utf8",
);

function rule(selector: string, source = CSS): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, `missing rule for ${selector}`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("}", start));
}

describe("Google control frame", () => {
  it("clips Google's control instead of flattening it", () => {
    const button = rule(
      '.egys-provider-all .egys-google-control [role="button"]',
    );
    expect(button).not.toMatch(/(?:^|[\s;{])height:\s*100%/m);
    expect(button).not.toMatch(/(?:^|[\s;{])padding:\s*0/m);
    expect(button).toMatch(/max-height:\s*100%/);
  });

  it("keeps the injected node inside the frame", () => {
    const host = rule(".egys-google-control .egys-google-button");
    expect(host).toMatch(/overflow:\s*hidden/);
  });

  it("keeps the provider box at its full hit height", () => {
    // The press target is the absolutely positioned pill inside the frame, so
    // `inset: 0` resolves against the padding box. A 1 px border therefore
    // turned 44 px of control into a 42 px button; the hairline is a shadow.
    const provider = rule(".egys-provider");
    expect(provider).not.toMatch(/(?:^|[\s;{])border:[^;]*\d+px/);
    expect(provider).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--line\)/);
    expect(provider).toMatch(/min-height:\s*44px/);
  });

  it("keeps the Google GSI iframe visible and aligned at hit height", () => {
    // Google Identity Services uses IntersectionObserver v2 visibility checks
    // and silently drops clicks on near-transparent iframes, while height: 100%
    // inside an auto-height wrapper falls back to 150 px and shifts the button
    // above the clipped 44 px frame.
    const iframe = rule(
      ".egys-google-control .egys-google-button iframe",
      OVERRIDE_CSS,
    );
    expect(iframe).toMatch(/opacity:\s*1\s*!important/);
    expect(iframe).toMatch(/height:\s*44px\s*!important/);
    expect(iframe).not.toMatch(/opacity:\s*0\./);
  });
});
