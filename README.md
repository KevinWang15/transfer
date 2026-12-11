# Transfer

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
   this device** on (the default), it reopens without asking again; **Lock**
   makes that device forget it.

To open a session someone gave you, use **Join a session** and paste the link
or ID. If no session has that ID yet, you can create one with it.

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
  nothing is kept after the page closes; **Lock** deletes it all.
- **Choosing your own session ID.** Random IDs can't be guessed. If you create
  a session with a memorable ID through **Join a session**, someone else could
  create it first with their own password; you would then see a password
  prompt for a session you didn't create. The same applies to any session
  that expires after sitting idle and empty: anyone who knows its ID can
  re-create it, and remembered devices then ask for the new password.

## Command-line API

Scripts use plaintext endpoints and authenticate with the session ID and
password as HTTP Basic credentials. The password goes in the `Authorization`
header only: requests that put it in the URL are refused, and requests from web
pages (with an `Origin` header) are rejected. In a session, **API** shows these
commands ready to copy.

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

# Download a file (images open inline unless ?download=1)
curl "${AUTH[@]}" -OJ "$BASE_URL/attachments/FILE_ID"

# Delete one message and its file, or everything in the session
curl "${AUTH[@]}" -X DELETE "$BASE_URL/sessions/$TRANSFER_SESSION/messages/MESSAGE_ID"
curl "${AUTH[@]}" -X DELETE "$BASE_URL/sessions/$TRANSFER_SESSION/history"
```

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

## Downloads and previews

Downloads are decrypted in the browser. Where supported (the end-to-end suite
verifies Chrome), a service worker (`/download-worker.js`) streams large files
straight to disk, so they never have to fit in memory. Safari and iOS browsers,
and any browser where the worker isn't active, decrypt in memory instead, which
limits the practical download size to the device's available memory. Images up
to 12 MiB are decrypted for inline previews.

## Retention and storage

Transfer keeps the newest 100 items in each session for up to three days. Idle
empty sessions are deleted after the same period; a device that remembers the
session re-creates it with the same password the next time it opens.

| Path                    | Contents                                                      |
| ----------------------- | ------------------------------------------------------------- |
| `data/transfer.sqlite3` | Sessions (salt, KDF settings, token hash), encrypted messages |
| `data/blobs/`           | Completed encrypted files                                     |
| `data/uploads/`         | Encrypted chunks of in-progress uploads                       |

## Configuration

| Variable                          |    Default | Purpose                                                            |
| --------------------------------- | ---------: | ------------------------------------------------------------------ |
| `PORT`                            |     `6611` | HTTP server port                                                   |
| `DATA_DIR`                        |     `data` | Database and file storage directory                                |
| `TRUST_PROXY`                     |    `false` | Proxies to trust for client addresses: hop count (`1`) or list     |
| `ALLOWED_ORIGINS`                 |          — | Extra origins allowed to call the browser API (comma-separated)    |
| `MESSAGE_RETENTION_COUNT`         |      `100` | Items kept per session                                             |
| `MESSAGE_RETENTION_SECONDS`       |   `259200` | Maximum item age, and idle time before an empty session is deleted |
| `MESSAGE_PRUNE_INTERVAL_SECONDS`  |       `60` | Retention sweep interval                                           |
| `UPLOAD_CHUNK_SIZE_BYTES`         |  `4194304` | Chunk size for large files                                         |
| `UPLOAD_MAX_CHUNK_SIZE_BYTES`     | `16777216` | Largest chunk the server accepts                                   |
| `UPLOAD_CONCURRENCY`              |        `3` | Parallel chunk uploads per file                                    |
| `UPLOAD_STALE_TTL_SECONDS`        |   `259200` | Age at which abandoned upload chunks are deleted                   |
| `UPLOAD_CLEANUP_INTERVAL_SECONDS` |     `3600` | Stale-upload sweep interval                                        |
| `AUTH_MAX_FAILURES`               |     `1000` | Wrong-password attempts allowed per client and session             |
| `AUTH_FAILURE_WINDOW_SECONDS`     |       `60` | Window for counting wrong-password attempts                        |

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
