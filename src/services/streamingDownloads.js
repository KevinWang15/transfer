import { bytesToBase64Url, randomBytes } from "../crypto/encoding.js";
import { BASE_PATH } from "../utils/basePath.js";

// The worker's scope is the app's base path; download-worker.js derives the
// same download prefix from it.
const WORKER_SCOPE = `${BASE_PATH}/`;
const WORKER_URL = `${BASE_PATH}/download-worker.js`;
const DOWNLOAD_PATH_PREFIX = `${BASE_PATH}/__transfer/download/`;
const READY_TIMEOUT_MS = 3000;
const KEEP_ALIVE_MS = 10000;

let registration;

function unavailable(message) {
  const error = new Error(message);
  error.code = "STREAM_UNAVAILABLE";
  return error;
}

// WebKit (every iOS browser, and Safari) does not reliably save streamed
// service-worker responses as downloads, so it uses in-page decryption.
function isWebKit(userAgent = navigator.userAgent) {
  return (
    /iPhone|iPad|iPod/.test(userAgent) ||
    (/Macintosh/.test(userAgent) && /Mobile\//.test(userAgent)) ||
    (/Safari\//.test(userAgent) &&
      !/Chrome\/|Chromium\/|CriOS\/|Edg\/|OPR\/|Android/.test(userAgent))
  );
}

// Service workers are unavailable in some private-browsing modes.
function streamingDownloadsSupported() {
  return "serviceWorker" in navigator && !isWebKit();
}

export function prepareStreamingDownloads() {
  if (!streamingDownloadsSupported() || registration) return registration;
  registration = navigator.serviceWorker
    .register(WORKER_URL, { scope: WORKER_SCOPE })
    .catch((error) => {
      console.warn("streaming downloads are unavailable", error);
      return null;
    });
  return registration;
}

function timeout(promise, milliseconds) {
  return Promise.race([
    promise,
    new Promise((resolve) =>
      window.setTimeout(() => resolve(null), milliseconds)
    ),
  ]);
}

async function activeWorker() {
  if (!(await prepareStreamingDownloads())) return null;
  const ready = await timeout(navigator.serviceWorker.ready, READY_TIMEOUT_MS);
  return ready?.active || null;
}

export async function streamingDownloadsAvailable() {
  return streamingDownloadsSupported() && Boolean(await activeWorker());
}

export async function streamDownload({
  url,
  token,
  file,
  filename,
  onProgress,
}) {
  const worker = await activeWorker();
  if (!worker) throw unavailable("The download worker is not active");

  const id = bytesToBase64Url(randomBytes(16));
  const channel = new MessageChannel();
  const port = channel.port1;
  const frame = document.createElement("iframe");
  let keepAlive;

  const cleanUp = () => {
    window.clearInterval(keepAlive);
    port.close();
    window.setTimeout(() => frame.remove(), 1000);
  };

  return new Promise((resolve, reject) => {
    let started = false;
    const startTimer = window.setTimeout(() => {
      if (!started) {
        cleanUp();
        reject(unavailable("The download worker did not respond"));
      }
    }, READY_TIMEOUT_MS);

    port.onmessage = ({ data }) => {
      if (data?.type === "registered") {
        frame.hidden = true;
        frame.title = "File download";
        // The worker names the file via Content-Disposition, so the URL
        // carries only the one-time ID, never the decrypted filename.
        frame.src = `${DOWNLOAD_PATH_PREFIX}${id}`;
        document.body.appendChild(frame);
      } else if (data?.type === "started") {
        started = true;
        window.clearTimeout(startTimer);
      } else if (data?.type === "progress") {
        onProgress?.(data.progress);
      } else if (data?.type === "done" || data?.type === "cancelled") {
        cleanUp();
        resolve(data.type);
      } else if (data?.type === "error") {
        window.clearTimeout(startTimer);
        cleanUp();
        reject(new Error(data.message || "The download failed"));
      }
    };
    // Messages extend the worker's lifetime while a long download streams.
    keepAlive = window.setInterval(
      () => worker.postMessage({ type: "transfer-keep-alive" }),
      KEEP_ALIVE_MS
    );
    worker.postMessage(
      {
        type: "transfer-register-download",
        id,
        url,
        token,
        filename,
        file: {
          uploadId: file.uploadId,
          chunkSize: file.chunkSize,
          totalChunks: file.totalChunks,
          size: file.size,
          key: file.key,
        },
      },
      [channel.port2]
    );
  });
}
