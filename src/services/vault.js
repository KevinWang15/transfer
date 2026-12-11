import { openMessage, sealMessage } from "../crypto/envelope.js";
import { encryptedChunkBytes } from "../shared/protocol.js";
import { getDevice } from "../utils/device.js";

// Holds the keys for one unlocked session and converts between server
// records (opaque envelopes) and the decrypted messages the UI renders.
export default class SessionVault {
  constructor({ sessionId, roomId, messageKey, token, device = getDevice() }) {
    this.sessionId = sessionId;
    this.roomId = roomId;
    this.messageKey = messageKey;
    this.token = token;
    this.device = device;
  }

  sender() {
    return { id: this.device.id, name: this.device.name };
  }

  sealText(text) {
    return sealMessage(this.messageKey, this.roomId, {
      type: "text",
      text,
      sender: this.sender(),
    });
  }

  sealFile(file) {
    return sealMessage(this.messageKey, this.roomId, {
      type: "file",
      name: file.name,
      size: file.size,
      mime: file.mime || "",
      uploadId: file.uploadId,
      chunkSize: file.chunkSize,
      totalChunks: file.totalChunks,
      key: file.key,
      sender: this.sender(),
    });
  }

  async openRecord(record) {
    const base = {
      id: record.id,
      clientId: record.clientId,
      createdAt: record.createdAt,
    };
    try {
      const payload = await openMessage(
        this.messageKey,
        this.roomId,
        record.envelope
      );
      const sender =
        payload.sender && typeof payload.sender === "object"
          ? {
              id: String(payload.sender.id || ""),
              name: String(payload.sender.name || "Unknown device"),
            }
          : { id: "", name: "Unknown device" };
      const own = Boolean(sender.id) && sender.id === this.device.id;

      if (record.kind === "text" && payload.type === "text") {
        return {
          ...base,
          sender,
          own,
          data: { type: "text", text: String(payload.text ?? "") },
        };
      }
      if (
        record.kind === "file" &&
        payload.type === "file" &&
        record.blob &&
        // Bind the decrypted metadata to the blob the server returned, so a
        // server cannot pair one file's name with another file's content.
        payload.uploadId === record.blob.id &&
        Number.isSafeInteger(payload.size) &&
        Number.isSafeInteger(payload.chunkSize) &&
        Number.isSafeInteger(payload.totalChunks) &&
        record.blob.size ===
          payload.totalChunks * encryptedChunkBytes(payload.chunkSize) &&
        typeof payload.key === "string"
      ) {
        return {
          ...base,
          sender,
          own,
          data: {
            type: "file",
            filename: String(payload.name || "file"),
            size: payload.size,
            mime: String(payload.mime || ""),
            file: {
              uploadId: payload.uploadId,
              chunkSize: payload.chunkSize,
              totalChunks: payload.totalChunks,
              size: payload.size,
              key: payload.key,
            },
          },
        };
      }
      throw new Error("Encrypted message does not match its record");
    } catch (error) {
      return {
        ...base,
        sender: { id: "", name: "Unknown" },
        own: false,
        data: { type: "undecryptable", kind: record.kind },
      };
    }
  }
}
