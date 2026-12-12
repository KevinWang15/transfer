// The path the app is served under, such as "/secure-file-transfer", or "" at the root.
// Create React App sets PUBLIC_URL at build time (see the Dockerfile).
export const BASE_PATH = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
