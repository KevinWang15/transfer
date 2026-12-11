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
  if (status >= 500) {
    console.error("request failed", request.method, request.path, error);
  }
  if (error?.details?.retryAfter) {
    response.set("Retry-After", String(error.details.retryAfter));
  }
  response.status(status).json({
    error: status >= 500 ? "Request failed" : error.message,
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
