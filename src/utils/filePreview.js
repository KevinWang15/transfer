export const MAX_INLINE_IMAGE_BYTES = 12 * 1024 * 1024;

// Raster formats browsers render safely in <img>. SVG is excluded on purpose.
const previewableImageMimeTypes = new Map([
  ["apng", "image/apng"],
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["gif", "image/gif"],
  ["ico", "image/x-icon"],
  ["jfif", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["pjp", "image/jpeg"],
  ["pjpeg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

export function fileExtension(filename) {
  const name = String(filename || "");
  const separator = name.lastIndexOf(".");
  return separator > -1 && separator < name.length - 1
    ? name.slice(separator + 1).toLowerCase()
    : "";
}

export function previewableImageMimeType(filename) {
  return previewableImageMimeTypes.get(fileExtension(filename)) || null;
}

export function isInlineImageSize(size) {
  return (
    Number.isSafeInteger(size) && size >= 0 && size <= MAX_INLINE_IMAGE_BYTES
  );
}
