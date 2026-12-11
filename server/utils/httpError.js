// Forwards errors from async Express handlers to the error middleware.
export const asyncRoute = (handler) => (request, response, next) =>
  Promise.resolve(handler(request, response, next)).catch(next);

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(error, request, response, next) {
  if (response.headersSent) {
    next(error);
    return;
  }
  if (!request.readableEnded && !request.destroyed) {
    request.resume();
  }
  const status =
    error instanceof HttpError
      ? error.status
      : error?.type === "entity.too.large"
      ? 413
      : error?.type === "entity.parse.failed"
      ? 400
      : 500;
  // An HttpError is a deliberate answer (such as 503 when storage is busy);
  // anything else is a bug worth a stack trace.
  // A client that disconnected mid-request (a dropped network, a cancelled
  // upload) isn't a server error either.
  const aborted =
    error?.code === "ECONNRESET" ||
    error?.code === "ERR_STREAM_PREMATURE_CLOSE" ||
    error?.message === "aborted";
  const expected = error instanceof HttpError || aborted;
  if (!expected && status >= 500) {
    // Log the stack only: some libraries attach request details (headers,
    // bodies) to error objects, and those can carry credentials.
    console.error(
      "request failed",
      request.method,
      request.path,
      error?.stack || String(error)
    );
  }
  if (error?.details?.retryAfter) {
    response.set("Retry-After", String(error.details.retryAfter));
  }
  response.status(status).json({
    error: expected || status < 500 ? error.message : "Request failed",
    code:
      error instanceof HttpError
        ? error.code
        : status === 413
        ? "PAYLOAD_TOO_LARGE"
        : status === 400
        ? "INVALID_REQUEST"
        : "INTERNAL_ERROR",
    ...(error?.details ? { details: error.details } : {}),
  });
}
