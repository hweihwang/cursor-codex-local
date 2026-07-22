export class AppError extends Error {
  constructor(
    message: string,
    readonly status = 500,
    readonly type = "server_error",
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function errorResponse(error: unknown): Response {
  const appError = error instanceof AppError
    ? error
    : new AppError(error instanceof Error ? error.message : String(error));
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
      headers: {
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
      },
    },
  );
}
