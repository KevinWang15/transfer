import path from "path";

function positiveIntegerFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function trustProxyFromEnv(value) {
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  const hops = Number(value);
  return Number.isSafeInteger(hops) && hops >= 0 ? hops : value;
}

const dataDir = path.resolve(process.env.DATA_DIR || "data");

export default {
  port: positiveIntegerFromEnv("PORT", 6611),
  trustProxy: trustProxyFromEnv(process.env.TRUST_PROXY),
  // Other origins whose pages may call the browser API, such as the
  // development UI. The app's own origin never needs listing.
  allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  paths: {
    dataDir,
    database: path.join(dataDir, "transfer.sqlite3"),
    blobs: path.join(dataDir, "blobs"),
    uploads: path.join(dataDir, "uploads"),
  },
  retention: {
    maxMessages: positiveIntegerFromEnv("MESSAGE_RETENTION_COUNT", 100),
    ttl: positiveIntegerFromEnv("MESSAGE_RETENTION_SECONDS", 86400 * 3),
    pruneInterval: positiveIntegerFromEnv("MESSAGE_PRUNE_INTERVAL_SECONDS", 60),
  },
  uploads: {
    chunkSize: positiveIntegerFromEnv(
      "UPLOAD_CHUNK_SIZE_BYTES",
      4 * 1024 * 1024
    ),
    maxChunkSize: positiveIntegerFromEnv(
      "UPLOAD_MAX_CHUNK_SIZE_BYTES",
      16 * 1024 * 1024
    ),
    concurrency: positiveIntegerFromEnv("UPLOAD_CONCURRENCY", 3),
    staleTtl: positiveIntegerFromEnv("UPLOAD_STALE_TTL_SECONDS", 86400 * 3),
    cleanupInterval: positiveIntegerFromEnv(
      "UPLOAD_CLEANUP_INTERVAL_SECONDS",
      60 * 60
    ),
  },
  // Wrong-password limit per client and session. Deliberately generous:
  // behind a gateway without TRUST_PROXY, every client shares one address.
  auth: {
    maxFailures: positiveIntegerFromEnv("AUTH_MAX_FAILURES", 1000),
    failureWindow: positiveIntegerFromEnv("AUTH_FAILURE_WINDOW_SECONDS", 60),
  },
};
