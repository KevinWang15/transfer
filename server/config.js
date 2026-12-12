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

// The path the app is served under, such as /transfer behind a shared
// hostname, or "" at the root. The frontend build must use the same path
// (PUBLIC_URL); the Docker image sets both from its BASE_PATH build argument.
function basePathFromEnv(value = "") {
  const basePath = String(value).replace(/\/+$/, "");
  if (basePath && !/^(\/[A-Za-z0-9._-]+)+$/.test(basePath)) {
    throw new Error(
      `BASE_PATH must be empty or a path such as /transfer, not "${value}"`
    );
  }
  return basePath;
}

const dataDir = path.resolve(process.env.DATA_DIR || "data");

// Where file chunks and the database live. "local" keeps everything in
// DATA_DIR. "s3" treats DATA_DIR as a bounded scratch space and S3 as the
// durable copy (see server/storage/).
function storageFromEnv(env) {
  const backend = env.STORAGE_BACKEND || "local";
  if (backend === "local") return { backend };
  if (backend !== "s3") {
    throw new Error(
      `STORAGE_BACKEND must be "local" or "s3", not "${backend}"`
    );
  }
  const prefix = String(env.S3_PREFIX || "").replace(/^\/+|\/+$/g, "");
  if (!env.S3_BUCKET)
    throw new Error("S3_BUCKET is required with STORAGE_BACKEND=s3");
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(prefix)) {
    throw new Error(
      "S3_PREFIX is required with STORAGE_BACKEND=s3: a path such as transfer or apps/transfer, under which every object is kept"
    );
  }
  const syncInterval = positiveIntegerFromEnv(
    "S3_SYNC_INTERVAL_SECONDS",
    15 * 60
  );
  return {
    backend,
    localDiskLimit: positiveIntegerFromEnv(
      "LOCAL_DISK_LIMIT_BYTES",
      5 * 1024 ** 3
    ),
    s3: {
      bucket: env.S3_BUCKET,
      prefix,
      region: env.S3_REGION || env.AWS_REGION || "us-east-1",
      endpoint: env.S3_ENDPOINT || undefined,
      forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
      maxConcurrency: positiveIntegerFromEnv("S3_MAX_CONCURRENCY", 4),
      syncInterval,
      reconcileInterval: positiveIntegerFromEnv(
        "S3_RECONCILE_INTERVAL_SECONDS",
        24 * 60 * 60
      ),
    },
  };
}

export default {
  port: positiveIntegerFromEnv("PORT", 6611),
  basePath: basePathFromEnv(process.env.BASE_PATH),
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
    chunks: path.join(dataDir, "chunks"),
    temp: path.join(dataDir, "tmp"),
  },
  storage: storageFromEnv(process.env),
  retention: {
    maxMessages: positiveIntegerFromEnv("MESSAGE_RETENTION_COUNT", 100),
    ttl: positiveIntegerFromEnv("MESSAGE_RETENTION_SECONDS", 86400 * 3),
    // A session with no messages is deleted once nobody has opened it for
    // this long. Nothing about it is kept on the server.
    emptySessionTtl: positiveIntegerFromEnv(
      "EMPTY_SESSION_TTL_SECONDS",
      86400 * 7
    ),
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
