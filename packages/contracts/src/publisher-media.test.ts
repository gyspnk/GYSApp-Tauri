import { expect, it } from "vitest";
import {
  featuredImageSrcSet,
  featuredImageUrl,
  featuredThumbnailUrl,
  isTjcImageUrl,
  isTjcUrl,
} from "./publisher-media.js";

const original = "https://tjcorguploads.s3.amazonaws.com/hero.jpg";
const image = (width: number) => ({
  width,
  source_url: `https://tjc.org/${width}.jpg`,
});
const media = {
  source_url: original,
  media_details: {
    sizes: {
      medium_large: image(768),
      medium: image(300),
      duplicate: image(300),
      invalid: { width: 500, source_url: "https://example.org/x.jpg" },
    },
  },
};

it("uses smaller thumbnails and orders unique responsive sources by width", () => {
  expect(featuredImageUrl(media)).toBe(original);
  expect(featuredThumbnailUrl(media)).toBe(image(300).source_url);
  expect(featuredImageSrcSet(media)).toBe(
    "https://tjc.org/300.jpg 300w, https://tjc.org/768.jpg 768w",
  );
});

it("keeps media and article hosts separate and falls back to valid variants", () => {
  expect(isTjcUrl(original)).toBe(false);
  expect(isTjcImageUrl(original)).toBe(true);
  expect(isTjcImageUrl("http://tjc.org/image.jpg")).toBe(false);
  expect(isTjcUrl("https://tjc.org.example.org/")).toBe(false);
  expect(featuredImageUrl({ ...media, source_url: "bad" })).toBe(
    image(768).source_url,
  );
  expect(featuredImageSrcSet(null)).toBeUndefined();
});
