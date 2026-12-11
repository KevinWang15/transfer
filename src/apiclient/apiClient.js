import { BASE_PATH } from "../utils/basePath.js";

class ApiError extends Error {
  constructor(message, { status = 0, code, details } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// The development UI and the API run on different ports of the same host,
// which also works from other devices on the LAN. In production the API is
// on the page's origin, under the same base path.
const development = process.env.NODE_ENV === "development";
const { hostname, origin, protocol } = window.location;
export const API_ORIGIN = development
  ? `${protocol}//${hostname}:${process.env.REACT_APP_API_PORT}`
  : origin;
export const API_PATH = development ? "" : BASE_PATH;
export const API_BASE = `${API_ORIGIN}${API_PATH}/`;

function apiUrl(path) {
  return `${API_BASE}api/${path}`;
}

function roomPath(roomId, suffix = "") {
  return `rooms/${encodeURIComponent(roomId)}${suffix}`;
}

function authorization(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function errorFromResponse(response) {
  const body = await response.json().catch(() => ({}));
  const retryAfter = Number(response.headers.get("retry-after"));
  return new ApiError(body.error || `Request failed (${response.status})`, {
    status: response.status,
    code: body.code,
    details: {
      ...(body.details || {}),
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
    },
  });
}

async function request(path, { method = "GET", token, json } = {}) {
  let response;
  try {
    response = await window.fetch(apiUrl(path), {
      method,
      headers: {
        ...authorization(token),
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: json === undefined ? undefined : JSON.stringify(json),
      cache: "no-store",
    });
  } catch {
    throw new ApiError("Could not reach the server", { code: "NETWORK" });
  }
  if (!response.ok) throw await errorFromResponse(response);
  return response.json();
}

let configPromise;

const ApiClient = {
  getConfig() {
    if (!configPromise) {
      configPromise = request("config").catch((error) => {
        configPromise = null;
        throw error;
      });
    }
    return configPromise;
  },

  getRoom(roomId) {
    return request(roomPath(roomId));
  },

  createRoom(roomId, { salt, kdf, token }) {
    return request(roomPath(roomId), {
      method: "PUT",
      token,
      json: { salt, kdf },
    });
  },

  async listMessages(roomId, token) {
    return (await request(roomPath(roomId, "/messages"), { token })).messages;
  },

  async postMessage(roomId, token, { clientId, envelope }) {
    return (
      await request(roomPath(roomId, "/messages"), {
        method: "POST",
        token,
        json: { clientId, envelope },
      })
    ).message;
  },

  deleteMessage(roomId, token, messageId) {
    return request(
      roomPath(roomId, `/messages/${encodeURIComponent(messageId)}`),
      { method: "DELETE", token }
    );
  },

  clearRoom(roomId, token) {
    return request(roomPath(roomId, "/messages"), { method: "DELETE", token });
  },

  initializeUpload(roomId, token, upload) {
    return request(roomPath(roomId, "/uploads"), {
      method: "POST",
      token,
      json: upload,
    });
  },

  putChunk(roomId, token, { uploadId, index, body, onProgress }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        "PUT",
        apiUrl(
          roomPath(
            roomId,
            `/uploads/${encodeURIComponent(uploadId)}/chunks/${index}`
          )
        )
      );
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded / event.total);
      };
      xhr.onerror = () =>
        reject(
          new ApiError("Network error while uploading", { code: "NETWORK" })
        );
      xhr.onabort = () =>
        reject(new ApiError("Upload was cancelled", { code: "ABORTED" }));
      xhr.onload = () => {
        let body = {};
        try {
          body = JSON.parse(xhr.responseText || "{}");
        } catch {
          // Keep the generic error below.
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(body);
          return;
        }
        const retryAfter = Number(xhr.getResponseHeader("Retry-After"));
        reject(
          new ApiError(body.error || `Upload failed (${xhr.status})`, {
            status: xhr.status,
            code: body.code,
            details: {
              ...(body.details || {}),
              ...(retryAfter > 0 ? { retryAfter } : {}),
            },
          })
        );
      };
      xhr.send(body);
    });
  },

  completeUpload(roomId, token, uploadId, { clientId, envelope }) {
    return request(
      roomPath(roomId, `/uploads/${encodeURIComponent(uploadId)}/complete`),
      { method: "POST", token, json: { clientId, envelope } }
    );
  },

  fileUrl(roomId, blobId) {
    return apiUrl(roomPath(roomId, `/files/${encodeURIComponent(blobId)}`));
  },

  // Fetches a file's encrypted bytes, from byte `from` onwards when resuming.
  async fetchFile(roomId, token, blobId, { from = 0 } = {}) {
    let response;
    try {
      response = await window.fetch(ApiClient.fileUrl(roomId, blobId), {
        headers: {
          ...authorization(token),
          ...(from ? { Range: `bytes=${from}-` } : {}),
        },
      });
    } catch {
      throw new ApiError("Could not download the file", { code: "NETWORK" });
    }
    if (!response.ok) throw await errorFromResponse(response);
    return response;
  },
};

export default ApiClient;
