// Captures UI screenshots from a running Transfer instance.
//
//   docker compose up -d
//   docker compose --profile tools up -d chrome-dev
//   node scripts/screenshots.mjs            # writes to ./e2e-artifacts/screens
//
// Override TRANSFER_BASE_URL, CDP_HOST, CDP_PORT, or SCREENSHOT_DIR as needed.
import path from "node:path";

import { connectBrowser } from "./lib/cdp.mjs";
import {
  acknowledgeNotice,
  addFiles,
  sampleFilesScript,
} from "./lib/fixtures.mjs";

const base = process.env.TRANSFER_BASE_URL || "http://localhost:3000";
const out = path.resolve(process.env.SCREENSHOT_DIR || "e2e-artifacts/screens");
const only = process.argv.slice(2);
const password = "orbit-velvet-42-lantern";
const shots = [];

// SCREENSHOT_SCHEME=dark captures the dark theme, into files named dark-*.
const scheme = process.env.SCREENSHOT_SCHEME || "light";
async function isolatedPage(options) {
  const page = await browser.newIsolatedPage(options);
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: scheme }],
  });
  return page;
}

async function shot(page, name) {
  if (only.length && !only.some((prefix) => name.startsWith(prefix))) return;
  const file = scheme === "light" ? `${name}.png` : `${scheme}-${name}.png`;
  shots.push(await page.screenshot(path.join(out, file)));
  console.log(`saved ${file}`);
}

const browser = await connectBrowser();
try {
  const desktop = await isolatedPage({ width: 1440, height: 900 });
  await desktop.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  await desktop.waitFor(
    "!!document.querySelector('.feedback-dialog .first-visit-rules')",
    "first-visit notice"
  );
  await shot(desktop, "00-notice-counting-down");
  await desktop.waitFor(
    "document.querySelector('.feedback-dialog-actions .primary')?.disabled === false",
    "notice countdown",
    10000
  );
  await shot(desktop, "00-notice-ready");
  await acknowledgeNotice(desktop);
  await shot(desktop, "01-home");

  await desktop.click(".home-actions .button.is-primary");
  await desktop.waitFor("!!document.querySelector('.unlock-card.is-create')");
  await shot(desktop, "02-create-session");

  await desktop.type("input[autocomplete='new-password']", password);
  await desktop.type("input[id$='-confirm']", password);
  await shot(desktop, "03-create-session-filled");
  await desktop.click(".unlock-submit");
  await desktop.waitFor(
    "!!document.querySelector('.session-empty-state')",
    "empty session",
    30000
  );
  await desktop.waitFor(
    "!!document.querySelector('.connection-state.connected')"
  );
  await shot(desktop, "04-empty-session");

  const sessionUrl = await desktop.evaluate("location.href");
  console.log(`session ${sessionUrl}`);

  await desktop.type(
    "textarea",
    "Design handoff is ready. Everything in this session is encrypted before it leaves the browser."
  );
  await desktop.press("Enter", { modifiers: 2 });
  await desktop.waitFor(
    "document.querySelectorAll('.message-text:not(.delivery-sending)').length === 1"
  );
  await desktop.evaluate(sampleFilesScript);
  await addFiles(desktop, ["image", "pdf"]);
  await desktop.waitFor(
    "document.querySelectorAll('.message-file').length === 2 && !!document.querySelector('.image-file-preview.is-decrypted img')",
    "uploaded files",
    30000
  );
  await desktop.waitFor(
    "!document.querySelector('.upload-progress-panel')",
    "upload panel to close",
    15000
  );
  await shot(desktop, "05-session-with-items");

  // Another device: a separate browser profile with no stored key.
  const phone = await isolatedPage({
    width: 390,
    height: 844,
    mobile: true,
    scale: 2,
  });
  // A link to a session that doesn't exist (new, mistyped, or deleted).
  await phone.goto(
    `${base}/s/qq7rt-m2vxk-4hpz8-wn3cd`,
    "!!document.querySelector('.feedback-dialog .first-visit-rules')"
  );
  await phone.waitFor(
    "document.querySelector('.feedback-dialog-actions .primary')?.disabled === false",
    "notice countdown",
    10000
  );
  await shot(phone, "00-mobile-notice");
  await acknowledgeNotice(phone);
  await phone.waitFor("!!document.querySelector('.unlock-card.is-missing')");
  await shot(phone, "06-mobile-missing-session");

  await phone.goto(
    sessionUrl,
    "!!document.querySelector('.unlock-card.is-join')"
  );
  await shot(phone, "06-mobile-unlock");
  await phone.type("input[autocomplete='current-password']", "wrong-password");
  await phone.click(".unlock-submit");
  await phone.waitFor("!!document.querySelector('.unlock-error')");
  await shot(phone, "07-mobile-wrong-password");
  await phone.type("input[autocomplete='current-password']", password);
  await phone.click(".unlock-submit");
  await phone.waitFor(
    "document.querySelectorAll('.message').length === 3",
    "decrypted history",
    30000
  );
  await phone.waitFor(
    "!!document.querySelector('.image-file-preview.is-decrypted img')"
  );
  await shot(phone, "08-mobile-session");

  // The headless browser has no emoji font, so the samples avoid emoji.
  await phone.type("textarea", "Got it on my phone, thanks.");
  await phone.press("Enter", { modifiers: 2 });
  await phone.type(
    "textarea",
    [
      "Build finished. Checksums:",
      "",
      "transfer-2.0.0.tar.gz   9f2c 41aa 07be 1d3e",
      "transfer-2.0.0.zip   b81e 6c09 d4f2 a77c",
      "",
      "Notes: https://example.com/releases/2.0",
    ].join("\n")
  );
  await phone.press("Enter", { modifiers: 2 });
  await desktop.waitFor(
    "document.querySelectorAll('.message:not(.delivery-sending)').length === 5",
    "live messages",
    15000
  );
  await shot(desktop, "09-desktop-live-update");
  await shot(phone, "09-mobile-conversation");

  // An upload in progress: let a few chunks through, then hold the rest.
  const held = [];
  let allowed = 0;
  let releasing = false;
  desktop.on("Fetch.requestPaused", ({ requestId }) => {
    if (releasing || allowed < 3) {
      allowed += 1;
      desktop.send("Fetch.continueRequest", { requestId }).catch(() => {});
    } else {
      held.push(requestId);
    }
  });
  await desktop.send("Fetch.enable", {
    patterns: [{ urlPattern: "*/uploads/*/chunks/*" }],
  });
  await addFiles(desktop, [
    ["pattern", 48 * 1024 * 1024, "launch-film.mov"],
    ["pattern", 6 * 1024 * 1024, "press-kit.zip"],
  ]);
  await desktop.waitFor(
    "Number(document.querySelector('.upload-current-track')?.getAttribute('aria-valuenow') || 0) > 5",
    "upload progress",
    30000
  );
  await shot(desktop, "13-uploading");
  releasing = true;
  await Promise.all(
    held.map((requestId) =>
      desktop.send("Fetch.continueRequest", { requestId }).catch(() => {})
    )
  );
  await desktop.send("Fetch.disable");
  await desktop.waitFor(
    "document.querySelectorAll('.message-file').length === 4",
    "uploads to finish",
    60000
  );
  await desktop.waitFor(
    "!document.querySelector('.upload-progress-panel')",
    "upload panel to close",
    15000
  );

  await desktop.click(".session-actions .button.is-primary");
  await desktop.waitFor("!!document.querySelector('.share-qr img')");
  await shot(desktop, "10-share-dialog");
  await desktop.press("Escape");

  await desktop.click("button[aria-label='More session options']");
  await shot(desktop, "12-session-menu");
  await desktop.click("button[aria-label='Command line and MCP access']");
  await desktop.waitFor("!!document.querySelector('.api-access')");
  await shot(desktop, "12-api-dialog");
  await desktop.press("Escape");

  await desktop.click(".image-file-preview.is-decrypted");
  await desktop.waitFor(
    "!!document.querySelector('.feedback-dialog-image.lightbox img')"
  );
  await shot(desktop, "11-image-viewer");
  await desktop.press("Escape");

  const home = await browser.newPage({ width: 1440, height: 900 });
  await home.goto(`${base}/`, "!!document.querySelector('.home-hero')");
  const errors = browser.pages.flatMap((page) => page.errors);
  if (errors.length) {
    console.error("page errors:", JSON.stringify(errors, null, 2));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
