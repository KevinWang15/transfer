// The S3 side of S3 storage. Every object lives under the configured prefix:
//
//   <prefix>/chunks/<uploadId>/<index>   one encrypted file chunk
//   <prefix>/db/transfer.sqlite3.gz      the latest database snapshot
//
// Nothing outside the prefix is ever read, written, listed, or deleted.
import fs from "fs";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

import config from "../config.js";

const CHUNK_KEY = /^chunks\/([0-9a-f-]{36})\/(\d{1,6})$/;

// Limits concurrent S3 requests, to keep load on S3 and this server steady.
function createLimiter(limit) {
  let active = 0;
  const waiting = [];
  return async (operation) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await operation();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

function isMissing(error) {
  return (
    error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404
  );
}

// Some S3-compatible services, or their access policies, refuse
// multi-object deletes while allowing single deletes.
function refusesBatchDelete(error) {
  const status = error?.$metadata?.httpStatusCode;
  return (
    [403, 405, 501].includes(status) ||
    ["AccessDenied", "NotImplemented", "MethodNotAllowed"].includes(error?.name)
  );
}

export function createS3Remote({
  bucket,
  prefix,
  region,
  endpoint,
  forcePathStyle,
  maxConcurrency,
  client = new S3Client({
    region,
    endpoint,
    forcePathStyle,
    maxAttempts: 5,
    // A stalled connection fails and is retried instead of hanging a sync.
    requestHandler: { connectionTimeout: 10 * 1000, requestTimeout: 60 * 1000 },
    // Plain requests work with every S3-compatible service.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  }),
}) {
  const limit = createLimiter(maxConcurrency);
  const key = (name) => `${prefix}/${name}`;
  let batchDeletes = true;

  async function deleteInBatches(names) {
    const gone = [];
    for (let offset = 0; offset < names.length; offset += 1000) {
      const batch = names.slice(offset, offset + 1000);
      const result = await limit(() =>
        client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: batch.map((name) => ({ Key: key(`chunks/${name}`) })),
              Quiet: true,
            },
          })
        )
      );
      const failed = new Set((result.Errors || []).map((error) => error.Key));
      gone.push(...batch.filter((name) => !failed.has(key(`chunks/${name}`))));
    }
    return gone;
  }

  // Objects that fail to delete are left for the next sync, unless none
  // could be deleted at all, which is reported.
  async function deleteOneByOne(names) {
    const failures = [];
    const results = await Promise.all(
      names.map((name) =>
        limit(() =>
          client.send(
            new DeleteObjectCommand({
              Bucket: bucket,
              Key: key(`chunks/${name}`),
            })
          )
        ).then(
          () => name,
          (error) => {
            if (isMissing(error)) return name;
            failures.push(error);
            return null;
          }
        )
      )
    );
    const gone = results.filter(Boolean);
    if (names.length && !gone.length) throw failures[0];
    return gone;
  }
  const chunkName = (uploadId, index) => `chunks/${uploadId}/${index}`;
  const snapshotName = "db/transfer.sqlite3.gz";

  return {
    putChunk(uploadId, index, filePath, size) {
      return limit(() =>
        client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key(chunkName(uploadId, index)),
            Body: fs.createReadStream(filePath),
            ContentLength: size,
            ContentType: "application/octet-stream",
          })
        )
      );
    },

    async getChunk(uploadId, index) {
      const response = await limit(() =>
        client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: key(chunkName(uploadId, index)),
          })
        )
      );
      return Buffer.from(await response.Body.transformToByteArray());
    },

    // Deletes chunk objects named "<uploadId>/<index>", up to 1,000 per
    // request, or one at a time where the service refuses batch deletes.
    // Returns the names that are gone (deleted or already absent).
    async deleteChunks(names) {
      if (batchDeletes) {
        try {
          return await deleteInBatches(names);
        } catch (error) {
          if (!refusesBatchDelete(error)) throw error;
          batchDeletes = false;
          console.warn(
            `S3 refused a multi-object delete (${error.name}); deleting objects one at a time`
          );
        }
      }
      return deleteOneByOne(names);
    },

    // Yields every chunk object under the prefix: { name, uploadId, index,
    // lastModified }. Objects that don't look like chunks are left alone.
    async *listChunks() {
      let token;
      do {
        const page = await limit(() =>
          client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: key("chunks/"),
              ContinuationToken: token,
            })
          )
        );
        for (const object of page.Contents || []) {
          const match = CHUNK_KEY.exec(object.Key.slice(prefix.length + 1));
          if (match) {
            yield {
              name: `${match[1]}/${match[2]}`,
              uploadId: match[1],
              index: Number(match[2]),
              lastModified: object.LastModified,
            };
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },

    putSnapshot(filePath, size) {
      return limit(() =>
        client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key(snapshotName),
            Body: fs.createReadStream(filePath),
            ContentLength: size,
            ContentType: "application/gzip",
          })
        )
      );
    },

    // Returns the snapshot's body stream, or null when there is none yet.
    async getSnapshot() {
      try {
        const response = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key(snapshotName) })
        );
        return { body: response.Body, lastModified: response.LastModified };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
  };
}

let remote;

// The configured S3 remote, or null with local storage.
export function getRemote() {
  if (config.storage.backend !== "s3") return null;
  remote ??= createS3Remote(config.storage.s3);
  return remote;
}
