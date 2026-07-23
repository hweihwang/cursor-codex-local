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

export function errorResponse(error: unknown): Response {
  const appError = error instanceof AppError
    ? error
    : new AppError(error instanceof Error ? error.message : String(error));
  const headers: Record<string, string> = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
  if (appError.retryAfterMs !== null) headers["retry-after"] = String(Math.max(1, Math.ceil(appError.retryAfterMs / 1_000)));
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
