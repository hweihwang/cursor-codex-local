export class AppError extends Error {
  constructor(
    message: string,
    readonly status = 500,
    readonly type = "server_error",
    readonly code: string | null = null,
    readonly retryAfterMs: number | null = null,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "AppError";
  }
}

const MAX_CLIENT_RETRY_AFTER_MS = 60_000;

export function securityHeaders(): Record<string, string> {
  return {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
}

export function retryAfterMs(headers: Headers): number | null {
  const maximumDelay = Number.MAX_SAFE_INTEGER - Date.now();
  const millisecondsValue = headers.get("retry-after-ms");
  const milliseconds = millisecondsValue === null ? Number.NaN : Number(millisecondsValue);
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return Math.min(milliseconds, maximumDelay);
  const value = headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, maximumDelay);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), maximumDelay) : null;
}

export function errorResponse(error: unknown): Response {
  const appError = error instanceof AppError
    ? error
    : new AppError(error instanceof Error ? error.message : String(error));
  const headers = securityHeaders();
  if (appError.retryAfterMs !== null) {
    headers["retry-after"] = String(Math.max(1, Math.ceil(Math.min(appError.retryAfterMs, MAX_CLIENT_RETRY_AFTER_MS) / 1_000)));
  }
  return Response.json(
    {
      error: {
        message: appError.message,
        type: appError.type,
        code: appError.code,
      },
    },
    {
      status: appError.status,
      headers,
    },
  );
}
