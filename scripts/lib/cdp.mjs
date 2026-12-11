// Minimal Chrome DevTools Protocol client for browser checks and screenshots.
// Uses the WebSocket built into Node.js 22+, so no browser automation package
// is needed.
import fs from "node:fs/promises";
import path from "node:path";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let lastError;
  do {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`
  );
}

async function cdpEndpoint(host, port) {
  // Chrome rejects DevTools requests whose Host header is not an IP or localhost.
  const { address } = await import("node:dns").then((dns) =>
    dns.promises.lookup(host)
  );
  return `http://${address}:${port}`;
}

export async function connectBrowser({
  host = process.env.CDP_HOST || "127.0.0.1",
  port = process.env.CDP_PORT || "9222",
} = {}) {
  const endpoint = await cdpEndpoint(host, port);
  await waitFor(
    () => fetch(`${endpoint}/json/version`).then((response) => response.ok),
    "Chrome DevTools"
  );
  const pages = [];
  const version = await fetch(`${endpoint}/json/version`).then((r) => r.json());
  const browserUrl = new URL(version.webSocketDebuggerUrl);
  browserUrl.host = new URL(endpoint).host;
  const browser = await rawSession(browserUrl);
  const contexts = [];
  const downloads = new Map();
  browser.on("Browser.downloadWillBegin", (event) =>
    downloads.set(event.guid, {
      name: event.suggestedFilename,
      state: "inProgress",
    })
  );
  browser.on("Browser.downloadProgress", (event) => {
    const download = downloads.get(event.guid) || {};
    downloads.set(event.guid, { ...download, ...event });
  });
  return {
    endpoint,
    pages,
    downloads,
    // Saves downloads from every profile under `directory` (in the browser's
    // filesystem), named by their download GUID.
    async allowDownloads(directory, browserContextId) {
      await browser.send("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: directory,
        eventsEnabled: true,
        ...(browserContextId ? { browserContextId } : {}),
      });
    },
    async newPage(options) {
      const page = await openPage(endpoint, options);
      pages.push(page);
      return page;
    },
    // A separate profile (own storage and service workers), like another device.
    async newIsolatedPage(options) {
      const { browserContextId } = await browser.send(
        "Target.createBrowserContext",
        { disposeOnDetach: true }
      );
      contexts.push(browserContextId);
      const { targetId } = await browser.send("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      const page = await openPage(endpoint, { ...options, targetId });
      page.browserContextId = browserContextId;
      pages.push(page);
      return page;
    },
    async close() {
      await Promise.all(pages.map((page) => page.close().catch(() => {})));
      for (const browserContextId of contexts) {
        await browser
          .send("Target.disposeBrowserContext", { browserContextId })
          .catch(() => {});
      }
      browser.close();
    },
  };
}

async function rawSession(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const handlers = new Map();
  socket.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    if (!packet.id) {
      for (const handler of handlers.get(packet.method) || [])
        handler(packet.params);
      return;
    }
    const request = pending.get(packet.id);
    if (!request) return;
    pending.delete(packet.id);
    if (packet.error) request.reject(new Error(JSON.stringify(packet.error)));
    else request.resolve(packet.result);
  });
  return {
    on(method, handler) {
      handlers.set(method, [...(handlers.get(method) || []), handler]);
    },
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => socket.close(),
  };
}

async function openPage(
  endpoint,
  { width = 1440, height = 900, mobile = false, scale = 1, targetId } = {}
) {
  const target = targetId
    ? (await fetch(`${endpoint}/json/list`).then((r) => r.json())).find(
        (candidate) => candidate.id === targetId
      )
    : await fetch(`${endpoint}/json/new?about:blank`, { method: "PUT" }).then(
        (response) => response.json()
      );
  const url = new URL(target.webSocketDebuggerUrl);
  url.host = new URL(endpoint).host;
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const handlers = new Map();
  const errors = [];
  socket.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    if (packet.id) {
      const request = pending.get(packet.id);
      pending.delete(packet.id);
      if (packet.error) request.reject(new Error(JSON.stringify(packet.error)));
      else request.resolve(packet.result);
    } else {
      for (const handler of handlers.get(packet.method) || [])
        handler(packet.params);
    }
  });

  const page = {
    target,
    errors,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, handler) {
      handlers.set(method, [...(handlers.get(method) || []), handler]);
    },
    async evaluate(expression) {
      const result = await this.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text
        );
      }
      return result.result.value;
    },
    async goto(url, readyExpression = "document.readyState === 'complete'") {
      await this.send("Page.navigate", { url });
      await this.waitFor(readyExpression, `page ${url}`);
    },
    waitFor(expression, label = expression, timeout) {
      return waitFor(() => this.evaluate(expression), label, timeout);
    },
    async center(selector) {
      return this.evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) throw new Error('Missing element ' + ${JSON.stringify(
          selector
        )});
        element.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = element.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
    },
    async click(selector) {
      await this.waitFor(
        `!!document.querySelector(${JSON.stringify(selector)})`,
        `element ${selector}`
      );
      // Background tabs in headless Chrome don't reliably handle input.
      await this.send("Page.bringToFront");
      // Like a person, wait until nothing (such as a toast) covers the target.
      const position = await waitFor(async () => {
        const point = await this.center(selector);
        const hit = await this.evaluate(`(() => {
          const target = document.querySelector(${JSON.stringify(selector)});
          const hit = document.elementFromPoint(${point.x}, ${point.y});
          return Boolean(target && hit && (target === hit || target.contains(hit)));
        })()`);
        return hit && point;
      }, `unobstructed ${selector}`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await this.send("Input.dispatchMouseEvent", {
          type,
          button: "left",
          clickCount: 1,
          ...position,
        });
      }
    },
    async hover(selector) {
      await this.send("Page.bringToFront");
      const position = await this.center(selector);
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        ...position,
      });
    },
    async type(selector, text) {
      await this.click(selector);
      await this.send("Input.insertText", { text });
    },
    async press(key, { modifiers = 0, code = key } = {}) {
      await this.send("Page.bringToFront");
      const keyCode = { Enter: 13, Escape: 27, Tab: 9 }[key] || 0;
      for (const type of ["keyDown", "keyUp"]) {
        await this.send("Input.dispatchKeyEvent", {
          type,
          key,
          code,
          modifiers,
          windowsVirtualKeyCode: keyCode,
          ...(type === "keyDown" && key === "Enter" ? { text: "\r" } : {}),
        });
      }
    },
    // Clicks `trigger`, catches the native file chooser it opens, and picks
    // `files` (paths on the browser's filesystem).
    async chooseFiles(trigger, files) {
      await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
      const opened = new Promise((resolve) => {
        this.on("Page.fileChooserOpened", resolve);
      });
      await this.click(trigger);
      const { backendNodeId } = await opened;
      await this.send("DOM.setFileInputFiles", { files, backendNodeId });
    },
    async setFiles(selector, files) {
      const { root } = await this.send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await this.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector,
      });
      await this.send("DOM.setFileInputFiles", { nodeId, files });
    },
    async screenshot(file) {
      await pause(250);
      const result = await this.send("Page.captureScreenshot", {
        format: "png",
      });
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, Buffer.from(result.data, "base64"));
      return file;
    },
    async close() {
      socket.close();
      await fetch(`${endpoint}/json/close/${target.id}`).catch(() => {});
    },
  };

  page.on("Runtime.exceptionThrown", (event) =>
    errors.push(event.exceptionDetails)
  );
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await page.send("DOM.enable");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: scale,
    mobile,
  });
  if (mobile) {
    await page.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  }
  return page;
}
