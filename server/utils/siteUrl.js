import config from "../config.js";

// The absolute URL of the app for this request, including BASE_PATH, such
// as https://tools.example.com/secure-file-transfer. Honors TRUST_PROXY.
export function siteUrl(request) {
  return `${request.protocol}://${request.get("host")}${config.basePath}`;
}
