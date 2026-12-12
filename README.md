# Transfer

<p><img src="./docs/images/logo.svg" alt="Transfer, end-to-end encrypted" width="340"></p>

A self-hosted, account-free space for moving files, images, and notes between
your devices. Every session is protected by a password, and everything is
encrypted in the browser before upload: the server stores only ciphertext and
can't read what you send.

> Web 版免登录文件传输助手 — a lightweight, self-hosted, end-to-end encrypted
> file-transfer assistant.

![Transfer home page](./docs/images/transfer-home.png)

## Highlights

- Password-protected sessions; a session link alone doesn't grant access
- End-to-end encryption (AES-256-GCM) for messages, file names, and file contents
- Unlock once per device; Transfer remembers a derived key, never the password
- Parallel, resumable uploads and streamed downloads for large files
- Image paste, decrypted image previews, and live updates across devices
- Share sheet with link and QR code, and per-device lock
- Command-line API and MCP endpoint for scripts and AI agents
- Automatic cleanup of old messages, files, and abandoned uploads

![A Transfer session with text, image, and file messages](./docs/images/transfer-session.png)

<p align="center">
  <img src="./docs/images/transfer-mobile.png" alt="Transfer session on a mobile viewport" width="390">
</p>

## How it works

1. **Create a session.** Transfer picks a random session ID such as
   `7hq2m-x9kfa-p3wde-c8rtn` and asks you to set a password (8+ characters;
   **Suggest one** generates a strong one).
2. **Share it.** Send the link or show the QR code to your other device, and
   share the password separately.
3. **Unlock.** The other device enters the password once. With **Remember on
   this device** on (the default), it reopens without asking again; **Lock on
   this device**, in the session's **⋯** menu, makes that device forget it.

To open a session someone gave you, use **Join with a link** and paste the
link or ID. If no session has that ID yet, you can create one with it.

## Quick start

```sh
docker build -t transfer .
mkdir -p data
docker run -d \
  --name transfer \
  --restart unless-stopped \
  -p 6611:6611 \
  -v "$PWD/data:/app/data" \
  transfer
```

Then open <http://localhost:6611>.

Browsers only provide the encryption APIs Transfer needs on secure origins, so
anywhere other than `localhost` you must serve Transfer over **HTTPS**. Put it
behind a reverse proxy that terminates TLS, forwards WebSockets (for
Socket.IO), and allows request bodies of at least the maximum chunk size plus
a few KiB, and that passes the original `Host` header.

To serve Transfer under a path on a shared hostname, such as
`https://tools.example.com/secure-file-transfer/`, build the image with that path. The
frontend bakes it in, and the server, Socket.IO, the command-line API and MCP
all move under it:

```sh
docker build --build-arg BASE_PATH=/secure-file-transfer -t transfer .
```

The proxy must forward the path unchanged; `/secure-file-transfer` redirects to
`/secure-file-transfer/`.

If the proxy sets `X-Forwarded-For`, set `TRUST_PROXY` to the number of proxies
in front of Transfer (usually `1`) or their addresses, so wrong-password
attempts are counted per client rather than per proxy. Avoid `TRUST_PROXY=true`
unless your proxy replaces `X-Forwarded-For`: it trusts the leftmost entry,
which clients can forge.

## Security model

**What the server can't see.** Message text, file names, file types, file
contents, and per-file keys are encrypted in the browser. The server stores
opaque envelopes and padded ciphertext; message sizes are rounded up to
power-of-two buckets and files to whole 4 MiB chunks (smaller files to the
next power of two from 64 KiB).

**Keys.** The password and a random per-session salt go through PBKDF2-SHA-256
(600,000 iterations) in the browser. HKDF splits the result into:

- a **message key** that encrypts every message and never leaves the browser;
- an **access token** that proves knowledge of the password. The server stores
  only its SHA-256 hash and requires the token on every API and WebSocket
  request.

Each file is encrypted with its own random key, in fixed-size chunks bound to
the file and their position. The file key travels inside the encrypted message.

**What the server and its operator can see.** When a session was created and
last used, how many messages it has, approximate sizes, upload and download
times, and client IP addresses. The browser app identifies a session to the
API by a SHA-256 digest of its ID, but page URLs and the command-line API carry
the session ID itself, so it can appear in web server or proxy logs. The ID is a locator, not a secret.

**Limits to be aware of:**

- **The password is the only secret.** Someone holding a copy of the database
  can try passwords offline against the stored hash, slowed only by PBKDF2.
  Use a long, unique password; the suggested ones have about 115 bits of
  entropy. Online guessing is rate limited per client and session. The default
  is deliberately generous (1,000 wrong passwords per minute), because behind
  a gateway without `TRUST_PROXY` every client shares one address; tighten
  `AUTH_MAX_FAILURES` if you can.
- **Passwords can't be changed or recovered.** Anyone who knows the password
  can read, post, delete items, or clear the session.
- **Members aren't authenticated to each other.** Everyone in a session shares
  one key, so anyone with the password can post under any device name,
  including one that shows as "You" on another device.
- **The command-line API and MCP receive the password.** Scripts and agents
  can't run the browser's encryption, so they send the session password to the
  server, which encrypts and decrypts on their behalf. The server uses it only
  within that request and never stores, caches, or logs it, and the test suite
  checks the server's output and data for it. This relies on trusting the
  server and the HTTPS gateways in front of it. Browser sessions never send the
  password.
- **The server delivers the app.** As with any web-based end-to-end
  encryption, a compromised or malicious server could ship modified JavaScript
  that captures passwords. Self-host it, serve it over HTTPS, and keep it
  patched. Production pages send a strict Content-Security-Policy.
- **Remembered sessions.** "Remember on this device" stores a derived key in
  `localStorage` (`transfer.sessions`), plus drafts and the keys of
  interrupted uploads. It can't open other sessions, but anyone with access to
  that browser profile can open this one, and could use the key to test
  password guesses offline. Turn it off on shared computers. With it off,
  nothing is kept after the page closes; **Lock on this device** deletes it all.
- **Choosing your own session ID.** Random IDs can't be guessed. If you create
  a session with a memorable ID through **Join with a link**, someone else could
  create it first with their own password; you would then see a password
  prompt for a session you didn't create. The same applies to any session
  that expires after sitting idle and empty: anyone who knows its ID can
  re-create it, and remembered devices then ask for the new password.

## Command-line API

Scripts use plaintext endpoints and authenticate with the session ID and
password as HTTP Basic credentials. The password goes in the `Authorization`
header only: requests that put it in the URL are refused, and requests from web
pages (with an `Origin` header) are rejected. In a session, **Command line and
MCP** in the **⋯** menu shows these commands ready to copy.

```sh
BASE_URL=https://transfer.example.com
export TRANSFER_SESSION=my-session
read -rs -p "Session password: " TRANSFER_PASSWORD; echo
AUTH=(-u "$TRANSFER_SESSION:$TRANSFER_PASSWORD")

# Send text (also accepts -d text=... or a JSON body)
curl "${AUTH[@]}" -F "text=hello from curl" "$BASE_URL/text"

# Upload a file; the optional `name` field sets the displayed filename
curl "${AUTH[@]}" -F "file=@./example.pdf" -F "name=release-notes.pdf" "$BASE_URL/file"

# Read the decrypted history
curl "${AUTH[@]}" "$BASE_URL/sessions/$TRANSFER_SESSION/history"

# Download a file (images open inline unless ?download=1); -C - resumes
curl "${AUTH[@]}" -OJ -C - "$BASE_URL/attachments/FILE_ID"

# Delete one message and its file, or everything in the session
curl "${AUTH[@]}" -X DELETE "$BASE_URL/sessions/$TRANSFER_SESSION/messages/MESSAGE_ID"
curl "${AUTH[@]}" -X DELETE "$BASE_URL/sessions/$TRANSFER_SESSION/history"
```

`POST /file` sends a file in one request, which is fine up to a few gigabytes
on a reliable network. For anything larger, use the resumable upload API, which
continues from the last whole chunk after a failure.
[`upload-resumable.sh`](./public/cli/upload-resumable.sh) wraps it and retries
until the upload is done. Every Transfer server serves it at
`$BASE_URL/cli/upload-resumable.sh`, and the session's **Command line and MCP**
dialog shows the command with a download link:

```sh
curl -fsSLO "$BASE_URL/cli/upload-resumable.sh" && chmod +x upload-resumable.sh
export TRANSFER_URL="$BASE_URL" TRANSFER_PASSWORD
./upload-resumable.sh ./disk-image.iso      # prints the upload ID; rerun to resume

# The underlying API
curl "${AUTH[@]}" -H "Content-Type: application/json" \
  -d '{"name":"disk-image.iso","size":10737418240}' "$BASE_URL/uploads"   # -> uploadId
curl "${AUTH[@]}" "$BASE_URL/uploads/UPLOAD_ID"                           # -> offset
tail -c +$((OFFSET + 1)) disk-image.iso | curl "${AUTH[@]}" -X PATCH \
  -H "Upload-Offset: $OFFSET" -T - "$BASE_URL/uploads/UPLOAD_ID"
```

Downloads support HTTP `Range` requests, so `curl -C -` and download managers
resume interrupted downloads.

Sending text or a file to a session that doesn't exist yet creates it with
that password (at least 8 characters). Responses:

- `POST /text` returns `{ "success": true, "messageId": 1 }`.
- `POST /file` returns `success`, `messageId`, `fileId`, and an absolute `url`.
  The URL requires the same credentials.
- History returns an array of
  `{ id, createdAt, sender, data: { type: "text", text } }` or
  `{ id, createdAt, sender, data: { type: "file", filename, size, mime, fileId, url } }`.
- Errors return a non-2xx status with `{ "error": "…", "code": "…" }`; for
  example `401 INCORRECT_PASSWORD`, `404 ROOM_NOT_FOUND`, or
  `429 TOO_MANY_ATTEMPTS` with a `Retry-After` header.

Messages and files sent this way are encrypted on the server with the same
format browsers use, so they appear live in every open browser, labeled
"Command line". Each request derives the session keys from the password
(about 0.3 s of CPU), so the server runs at most two derivations at once.

## MCP

AI agents connect to the Streamable HTTP endpoint at `/mcp`, with the session
ID and password configured as an HTTP Basic `Authorization` header. Credentials
are never tool arguments, so they stay out of the agent's conversation. Each
MCP configuration works with one session.

```sh
printf '%s' "$TRANSFER_SESSION:$TRANSFER_PASSWORD" | base64 | tr -d '\n'
```

```json
{
  "mcpServers": {
    "transfer": {
      "url": "https://transfer.example.com/mcp",
      "headers": { "Authorization": "Basic <output of the command above>" }
    }
  }
}
```

| Tool                  | Purpose                                                       |
| --------------------- | ------------------------------------------------------------- |
| `send_text`           | Send a text message (creates the session if it doesn't exist) |
| `upload_file`         | Upload base64-encoded content up to 10 MiB                    |
| `get_session_history` | Read the decrypted messages, with file IDs and URLs           |
| `download_file`       | Download and decrypt a file up to 10 MiB as base64            |
| `delete_message`      | Delete one message and its file                               |
| `clear_session`       | Permanently delete everything in the session                  |

Use the command-line API for files larger than 10 MiB.

## Large files

Transfer is built for files of 10 GB and more; the soak tests move a 10 GiB
file through both the browser and the command-line API, with local and S3
storage (see [Development](#development)).

- **Browser uploads** are split into 4 MiB chunks, encrypted, and sent three
  at a time. A dropped network pauses the upload, which retries for up to 10
  minutes before giving up. If the page closes, picking the same file again in
  the same session resumes from the chunks the server already has (the session
  shows which uploads didn't finish). Resume works for sessions remembered on
  this device, since resuming needs the file's key.
- **Browser downloads** stream to disk through a service worker in Chromium
  browsers and Firefox, and survive dropped connections by continuing from the
  next chunk. Safari and iOS decrypt in memory, which limits downloads to what
  the device can hold.
- **Command-line transfers** use the resumable upload API and `Range`
  downloads described above.
- **Server resources** stay flat regardless of file size: about 200 MB of
  memory in the soak tests, and with S3 storage, local disk stays under
  `LOCAL_DISK_LIMIT_BYTES` even for files larger than the limit.
- **Limits.** A file can have up to 100,000 chunks (about 390 GiB at the default
  chunk size). Behind a reverse proxy, allow request bodies of at least 16 MiB,
  and disable request timeouts and buffering for `/file` and `/uploads` (nginx:
  `proxy_request_buffering off; proxy_read_timeout 1h;`).

## Downloads and previews

Downloads are decrypted in the browser. Where supported (the end-to-end suite
verifies Chrome), a service worker (`/download-worker.js`) streams large files
straight to disk, so they never have to fit in memory. Safari and iOS browsers,
and any browser where the worker isn't active, decrypt in memory instead, which
limits the practical download size to the device's available memory. Images up
to 12 MiB are decrypted for inline previews.

## Retention and storage

Transfer is for moving files, not storing them. Messages and files are deleted
three days after they're sent. A session with no messages that nobody
opens for seven days is deleted, and the server keeps no record of it. A device
that remembers the session sets it up again with the same password the next
time it opens, and says so. Anyone else who opens its link sees that the
session doesn't exist and may have been deleted, and can start a new one.

Each browser's first visit shows these rules in a notice whose **I understand**
button unlocks after a three-second countdown.

Files are stored as their encrypted chunks (4 MiB each, padded), never merged
into one file; downloads stream the chunks in order. There are two storage
backends.

### Local storage (default)

Everything lives in `DATA_DIR`:

| Path                    | Contents                                                      |
| ----------------------- | ------------------------------------------------------------- |
| `data/transfer.sqlite3` | Sessions (salt, KDF settings, token hash), encrypted messages |
| `data/chunks/`          | Encrypted file chunks, one directory per file                 |

### S3 storage

With `STORAGE_BACKEND=s3`, S3 holds the durable copy and `DATA_DIR` becomes a
bounded scratch space. It is meant for one server instance whose local disk may
be lost.

- **Prefix.** `S3_PREFIX` is required, and every object lives under it:
  `<prefix>/chunks/<file>/<index>` for chunks and
  `<prefix>/db/transfer.sqlite3.gz` for the database snapshot. Nothing outside
  the prefix is read, written, listed, or deleted.
- **Batched writes.** New chunks are written to local disk. Every
  `S3_SYNC_INTERVAL_SECONDS` (15 minutes by default), chunks of finished files
  are copied to S3 and then, if anything changed, a compressed database snapshot
  is uploaded. If the disk fails, at most one interval of activity is lost
  (well within a 1-hour recovery point objective). Files deleted before their
  sync never reach S3, and interrupted uploads stay local until they finish or
  expire.
- **Bounded local disk.** Chunks, the database, and writes in progress stay
  under `LOCAL_DISK_LIMIT_BYTES` (5 GiB). When usage passes 90%, chunks already
  in S3 are evicted, least recently used first, down to 75%. If that isn't
  enough, unsynced chunks (including those of uploads still in progress) are
  copied to S3 early so they can be evicted. A file larger than the limit
  still uploads; a write that can't get space within 30 seconds gets `503`
  with `Retry-After`, which the browser retries.
- **Reads.** Chunks are read from local disk when present; otherwise from S3,
  and kept locally if there is room.
- **Deletion.** Deleting or expiring a message, clearing a session, or
  abandoning an upload removes its chunks locally at once and from S3 at the
  next sync, with batched `DeleteObjects` calls. A daily sweep also deletes any
  chunk object under the prefix that the database doesn't reference, such as
  those uploaded after the snapshot a restore came from.
- **Recovery.** If `DATA_DIR` has no database at startup, the latest snapshot is
  restored from S3. A clean shutdown (`SIGTERM`) syncs first, so restarts lose
  nothing; give it time, for example `docker stop --time 60`.
- **Load.** At most `S3_MAX_CONCURRENCY` S3 requests run at once. Each chunk is
  one `PUT`; there are no multipart uploads or merge steps.

Credentials come from the standard AWS sources (`AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY`, a profile, or an instance role). The bucket must exist.
The credentials need `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and
`s3:ListBucket` for the prefix. S3-compatible services work with
`S3_ENDPOINT` (and usually `S3_FORCE_PATH_STYLE=true`).

## Configuration

| Variable                          |      Default | Purpose                                                           |
| --------------------------------- | -----------: | ----------------------------------------------------------------- |
| `PORT`                            |       `6611` | HTTP server port                                                  |
| `DATA_DIR`                        |       `data` | Database and file storage directory                               |
| `BASE_PATH`                       |            — | Path the app is served under; set as a build argument (see above) |
| `TRUST_PROXY`                     |      `false` | Proxies to trust for client addresses: hop count (`1`) or list    |
| `ALLOWED_ORIGINS`                 |            — | Extra origins allowed to call the browser API (comma-separated)   |
| `MESSAGE_RETENTION_SECONDS`       |     `259200` | Maximum item age                                                  |
| `EMPTY_SESSION_TTL_SECONDS`       |     `604800` | Time without visits before a session with no messages is deleted  |
| `MESSAGE_PRUNE_INTERVAL_SECONDS`  |         `60` | Retention sweep interval                                          |
| `UPLOAD_CHUNK_SIZE_BYTES`         |    `4194304` | Chunk size for large files                                        |
| `UPLOAD_MAX_CHUNK_SIZE_BYTES`     |   `16777216` | Largest chunk the server accepts                                  |
| `UPLOAD_CONCURRENCY`              |          `3` | Parallel chunk uploads per file                                   |
| `UPLOAD_STALE_TTL_SECONDS`        |     `259200` | Age at which abandoned upload chunks are deleted                  |
| `UPLOAD_CLEANUP_INTERVAL_SECONDS` |       `3600` | Stale-upload sweep interval                                       |
| `AUTH_MAX_FAILURES`               |       `1000` | Wrong-password attempts allowed per client and session            |
| `AUTH_FAILURE_WINDOW_SECONDS`     |         `60` | Window for counting wrong-password attempts                       |
| `STORAGE_BACKEND`                 |      `local` | `local`, or `s3` for S3 storage                                   |
| `S3_BUCKET`                       |            — | Bucket for S3 storage (required with `s3`)                        |
| `S3_PREFIX`                       |            — | Path within the bucket for all objects (required with `s3`)       |
| `S3_REGION`                       |  `us-east-1` | Bucket region (or `AWS_REGION`)                                   |
| `S3_ENDPOINT`                     |            — | Endpoint of an S3-compatible service                              |
| `S3_FORCE_PATH_STYLE`             |      `false` | Use path-style requests (`true` for most S3-compatible services)  |
| `S3_SYNC_INTERVAL_SECONDS`        |        `900` | How often chunks and the database snapshot are synced to S3       |
| `S3_MAX_CONCURRENCY`              |          `4` | Concurrent S3 requests                                            |
| `S3_RECONCILE_INTERVAL_SECONDS`   |      `86400` | How often unreferenced objects under the prefix are swept         |
| `LOCAL_DISK_LIMIT_BYTES`          | `5368709120` | Local disk budget with S3 storage, including the database         |

## Development

Everything runs in containers. You need Docker with Compose v2.

```sh
# API on :6611 (restarts on server changes) and the UI on :3000 (hot reload)
docker compose up --build

# Unit and integration tests
docker compose run --rm api npm test

# Browser end-to-end tests against the production build, in headless Chrome
docker compose --profile e2e up --build --exit-code-from e2e e2e

# Stop, and delete the development database and files
docker compose down -v
```

Soak tests move very large files through the real stack. They need a machine
with room to spare (about 40 GB of disk for a 10 GiB file) and podman or
Docker; `scripts/soak/remote.sh` runs each scenario and records server memory
and disk use every 2 seconds:

```sh
scripts/soak/remote.sh api-local      # curl-style upload, Range resume, resumable upload
scripts/soak/remote.sh api-s3         # the same with S3 storage and a 5 GiB disk limit
scripts/soak/remote.sh browser-local  # Chrome: upload, reload, resume, network drops
scripts/soak/remote.sh browser-s3
SOAK_FILE=mid.bin SOAK_RUNNER_ENV="-e SOAK_MODE=slow-download" \
  scripts/soak/remote.sh browser-local  # a throttled download lasting minutes
```

To develop or test against S3 storage, start the bundled SeaweedFS S3 service:

```sh
docker compose --profile s3 up -d s3

# S3 storage tests (they create their own bucket)
docker compose run --rm -e S3_TEST_ENDPOINT=http://s3:8333 api npm test

# Dev stack on S3: put these in .env, create the bucket, restart
#   TRANSFER_STORAGE=s3
#   TRANSFER_S3_ENDPOINT=http://s3:8333
#   TRANSFER_S3_BUCKET=transfer
#   TRANSFER_S3_PREFIX=dev
docker compose run --rm -e S3_BUCKET=transfer -e S3_ENDPOINT=http://s3:8333 \
  -e S3_FORCE_PATH_STYLE=true api node scripts/create-bucket.mjs
docker compose up -d
```

Open <http://localhost:3000>. The UI calls the API on port 6611 of the same
host. Ports bind to `127.0.0.1`; set `TRANSFER_BIND=0.0.0.0` to reach the dev
server from other devices (they will need HTTPS, or a browser flag that treats
your dev origin as secure, for the encryption APIs to work). Set
`TRANSFER_POLLING=true` if file changes don't trigger reloads.

Rebuild the image (`docker compose up --build`) after changing
`package.json`. To capture UI screenshots from the running dev stack:

```sh
docker compose --profile tools up -d chrome-dev
node scripts/screenshots.mjs      # Node.js 22+; writes e2e-artifacts/screens/
```

The end-to-end suite drives two isolated browser profiles as two devices. It
checks password creation and rejection, live delivery, decrypted previews, a
9 MiB streamed download verified byte for byte, deletion, lock and remember,
and that neither the server nor `localStorage` ever holds plaintext or the
password. Results and screenshots are written to `e2e-artifacts/`.

Without Docker, use Node.js 22 or newer: `npm ci`, then run
`node --watch server/index.js` and `npm run start-frontend` in two terminals.
`npm run build` writes the production UI to `server/frontend/`, which
`npm start` serves. `npm run format` applies Prettier.

### Layout

| Path                        | Purpose                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| `src/crypto/`               | Key derivation, message envelopes, and file chunk encryption                 |
| `src/services/`             | Unlocking, upload, download, and the decrypted-session vault                 |
| `src/shared/protocol.js`    | Constants shared by browser and server                                       |
| `public/download-worker.js` | Service worker for streamed decrypted downloads                              |
| `server/`                   | Express API, command-line API, MCP, Socket.IO, SQLite storage, and retention |
| `scripts/`                  | Browser end-to-end tests and screenshot capture                              |
