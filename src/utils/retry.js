// Retries for long transfers. A 10 GB upload or download outlasts many
// network blips, so a transfer gives up only after `patienceMs` without
// success, not after a fixed number of attempts. While the browser reports
// being offline, it waits for the network instead of burning retries.
export const TRANSFER_PATIENCE_MS = 10 * 60 * 1000;

export function retryable(error) {
  return (
    !error.status ||
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500
  );
}

export function backoffDelay(attempt, retryAfterSeconds) {
  const exponential = Math.min(15000, 500 * 2 ** attempt) + Math.random() * 250;
  return Math.max(exponential, (retryAfterSeconds || 0) * 1000);
}

function waitForNetwork(maxMs) {
  if (typeof navigator === "undefined" || navigator.onLine !== false) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      window.removeEventListener("online", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    window.addEventListener("online", done);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry(
  operation,
  { patienceMs = TRANSFER_PATIENCE_MS, now = Date.now, wait = sleep } = {}
) {
  let failingSince = null;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      failingSince ??= now();
      if (!retryable(error) || now() - failingSince >= patienceMs) throw error;
      await waitForNetwork(patienceMs);
      await wait(backoffDelay(attempt, error.details?.retryAfter));
    }
  }
}
