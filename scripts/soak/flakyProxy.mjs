// A TCP proxy for soak tests that can cut every open connection and refuse
// new ones for a while, like a network drop or a server restart seen from
// the client.
import net from "node:net";

export async function startFlakyProxy({ listenPort, targetHost, targetPort }) {
  const sockets = new Set();
  let offlineUntil = 0;
  let bytes = 0;
  // Server-to-client bandwidth limit, in bytes per second (0: unlimited).
  let rate = 0;
  let windowStart = Date.now();
  let windowBytes = 0;
  const forward = (from, to) => {
    from.on("data", (chunk) => {
      if (!to.write(chunk)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
      if (!rate) return;
      const now = Date.now();
      if (now - windowStart >= 100) {
        windowStart = now;
        windowBytes = 0;
      }
      windowBytes += chunk.length;
      if (windowBytes > rate / 10) {
        from.pause();
        setTimeout(() => from.resume(), 100 - (now - windowStart));
      }
    });
  };

  const server = net.createServer((client) => {
    if (Date.now() < offlineUntil) {
      client.destroy();
      return;
    }
    const upstream = net.connect(targetPort, targetHost);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
    }
    client.on("data", (chunk) => (bytes += chunk.length));
    client.pipe(upstream);
    forward(upstream, client);
    const closeBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("close", closeBoth);
    upstream.on("close", closeBoth);
  });
  await new Promise((resolve) =>
    server.listen(listenPort, "127.0.0.1", resolve)
  );

  return {
    url: `http://localhost:${listenPort}`,
    bytesFromClient: () => bytes,
    throttle(bytesPerSecond) {
      rate = bytesPerSecond;
    },
    // Cuts every connection, then refuses new ones for `milliseconds`.
    drop(milliseconds = 0) {
      offlineUntil = Date.now() + milliseconds;
      for (const socket of sockets) socket.destroy();
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
