import { HttpError } from "./httpError.js";

// Parses a single-range `Range: bytes=...` header against a resource of
// `size` bytes. Returns null for a full response, or { start, end }
// (inclusive). Multiple ranges aren't supported and get the full response.
export function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return null;
  let start;
  let end;
  if (!match[1]) {
    // A suffix range: the last N bytes.
    const length = Number(match[2]);
    start = Math.max(0, size - length);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  }
  if (!Number.isSafeInteger(start) || start >= size || end < start) {
    throw new HttpError(
      416,
      "RANGE_NOT_SATISFIABLE",
      "Requested range is outside the file",
      {
        size,
      }
    );
  }
  return { start, end };
}

// Sets the status and headers for a full or ranged response.
export function setRangeHeaders(response, range, size, headers) {
  response.status(range ? 206 : 200).set({
    ...headers,
    "Accept-Ranges": "bytes",
    "Content-Length": String(range ? range.end - range.start + 1 : size),
    ...(range
      ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }
      : {}),
  });
}

// Trims a sequence of `pieceSize` pieces, the first of which starts at byte
// `offset` of the resource, to the bytes [start, end].
export async function* sliceRange(pieces, { offset, start, end }) {
  let position = offset;
  for await (const piece of pieces) {
    const from = Math.max(0, start - position);
    const to = Math.min(piece.length, end - position + 1);
    if (to > from) yield piece.subarray(from, to);
    position += piece.length;
    if (position > end) return;
  }
}
