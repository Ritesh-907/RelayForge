export type ErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "VALIDATION_ERROR"
  | "SSRF_TARGET_REJECTED"
  | "PAYLOAD_TOO_LARGE"
  | "RATE_LIMIT_EXCEEDED"
  | "INTERNAL_ERROR";

export interface ErrorDetail {
  path: string;
  message: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: ErrorDetail[];

  constructor(params: {
    statusCode: number;
    code: ErrorCode;
    message: string;
    details?: ErrorDetail[];
    cause?: unknown;
  }) {
    super(params.message, { cause: params.cause });
    this.name = "AppError";
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.details = params.details;
  }
}

export function unauthorized(message = "Invalid or missing API key"): AppError {
  return new AppError({ statusCode: 401, code: "UNAUTHORIZED", message });
}

export function notFound(resource = "Resource"): AppError {
  return new AppError({
    statusCode: 404,
    code: "NOT_FOUND",
    message: `${resource} not found`
  });
}

export function conflict(message: string): AppError {
  return new AppError({ statusCode: 409, code: "CONFLICT", message });
}

export function validationError(
  message: string,
  details?: ErrorDetail[]
): AppError {
  return new AppError({
    statusCode: 422,
    code: "VALIDATION_ERROR",
    message,
    details
  });
}

export function ssrfRejected(message: string): AppError {
  return new AppError({
    statusCode: 422,
    code: "SSRF_TARGET_REJECTED",
    message
  });
}
