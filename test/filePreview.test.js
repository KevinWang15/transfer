import assert from "node:assert/strict";
import test from "node:test";

import {
  fileExtension,
  isInlineImageSize,
  MAX_INLINE_IMAGE_BYTES,
  previewableImageMimeType,
} from "../src/utils/filePreview.js";

test("browser-safe raster image names are eligible for inline previews", () => {
  assert.equal(fileExtension("holiday.photo.JPEG"), "jpeg");
  assert.equal(fileExtension("README"), "");
  assert.equal(previewableImageMimeType("holiday.photo.JPEG"), "image/jpeg");
  assert.equal(previewableImageMimeType("animation.webp"), "image/webp");
  assert.equal(previewableImageMimeType("vector.svg"), null);
  assert.equal(previewableImageMimeType("photo.png.exe"), null);
});

test("automatic image previews have a strict file-size ceiling", () => {
  assert.equal(isInlineImageSize(0), true);
  assert.equal(isInlineImageSize(MAX_INLINE_IMAGE_BYTES), true);
  assert.equal(isInlineImageSize(MAX_INLINE_IMAGE_BYTES + 1), false);
  assert.equal(isInlineImageSize(-1), false);
  assert.equal(isInlineImageSize(1.5), false);
});
