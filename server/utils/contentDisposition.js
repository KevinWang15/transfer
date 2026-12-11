// RFC 6266 Content-Disposition with an ASCII fallback and a UTF-8 filename.
export function contentDisposition(filename, type = "attachment") {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
