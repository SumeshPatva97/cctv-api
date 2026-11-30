/**
 * Error model of the API contract (docs/API-CONTRACT.md §1). Throw one of these from any
 * layer; the error middleware turns it into the standard envelope:
 *
 *   { "error": { "code", "message", "requestId", "details": [...] } }
 */

export const ERROR_CODES = {
  VALIDATION_ERROR: 400,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  SESSION_REVOKED: 401,
  FORBIDDEN: 403,
  CSRF_FAILED: 403,
  MFA_ENROLLMENT_REQUIRED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INVALID_STATE_TRANSITION: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_IN_PROGRESS: 409,
  UNPROCESSABLE: 422,
  ACCOUNT_LOCKED: 423,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  STREAMING_UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

/** One entry of `error.details`. Validation and conflict errors use `{ path, message }`. */
export type ErrorDetail = { path?: string; message?: string } & Record<string, unknown>;

export type ErrorEnvelope = {
  error: { code: ErrorCode; message: string; requestId: string; details: ErrorDetail[] };
};

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: ErrorDetail[];
  /** Extra response headers (e.g. Retry-After). */
  readonly headers: Record<string, string>;

  constructor(
    code: ErrorCode,
    message: string,
    options: { details?: ErrorDetail[]; headers?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.status = ERROR_CODES[code];
    this.details = options.details ?? [];
    this.headers = options.headers ?? {};
  }
}

export class ValidationError extends AppError {
  constructor(details: ErrorDetail[] = [], message = 'Request validation failed') {
    super('VALIDATION_ERROR', message, { details });
  }
}

export class IdempotencyKeyRequiredError extends AppError {
  constructor(message = 'A valid Idempotency-Key header (8–128 characters) is required') {
    super('IDEMPOTENCY_KEY_REQUIRED', message);
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = 'Authentication required') {
    super('UNAUTHENTICATED', message);
  }
}

export class InvalidCredentialsError extends AppError {
  constructor(message = 'Invalid email or password') {
    super('INVALID_CREDENTIALS', message);
  }
}

export class SessionRevokedError extends AppError {
  constructor(message = 'Session is no longer valid; please sign in again') {
    super('SESSION_REVOKED', message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action') {
    super('FORBIDDEN', message);
  }
}

export class CsrfError extends AppError {
  constructor(message = 'CSRF validation failed') {
    super('CSRF_FAILED', message);
  }
}

export class MfaEnrollmentRequiredError extends AppError {
  constructor(message = 'Multi-factor authentication must be set up before continuing') {
    super('MFA_ENROLLMENT_REQUIRED', message);
  }
}

export class PasswordChangeRequiredError extends AppError {
  constructor(message = 'Password must be changed before continuing') {
    super('PASSWORD_CHANGE_REQUIRED', message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super('NOT_FOUND', message);
  }
}

export class ConflictError extends AppError {
  /** `details` should name the offending field(s): `[{ path: 'email', message: '…' }]`. */
  constructor(message = 'Resource conflict', details: ErrorDetail[] = []) {
    super('CONFLICT', message, { details });
  }
}

export class InvalidStateTransitionError extends AppError {
  constructor(message: string, details: ErrorDetail[] = []) {
    super('INVALID_STATE_TRANSITION', message, { details });
  }
}

export class IdempotencyKeyReusedError extends AppError {
  constructor(message = 'This Idempotency-Key was already used with a different request') {
    super('IDEMPOTENCY_KEY_REUSED', message);
  }
}

export class IdempotencyInProgressError extends AppError {
  constructor(message = 'A request with this Idempotency-Key is still being processed') {
    super('IDEMPOTENCY_IN_PROGRESS', message);
  }
}

export class UnprocessableError extends AppError {
  constructor(message: string, details: ErrorDetail[] = []) {
    super('UNPROCESSABLE', message, { details });
  }
}

export class AccountLockedError extends AppError {
  constructor(retryAfterSeconds: number) {
    const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
    super('ACCOUNT_LOCKED', 'Account is temporarily locked after too many failed sign-in attempts', {
      details: [{ retryAfterSeconds: seconds }],
      headers: { 'Retry-After': String(seconds) },
    });
  }
}

export class RateLimitedError extends AppError {
  constructor(retryAfterSeconds: number, message = 'Too many requests; please retry later') {
    const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
    super('RATE_LIMITED', message, {
      details: [{ retryAfterSeconds: seconds }],
      headers: { 'Retry-After': String(seconds) },
    });
  }
}

export class InternalError extends AppError {
  constructor(message = 'An unexpected error occurred', cause?: unknown) {
    super('INTERNAL_ERROR', message, { cause });
  }
}

export class NotImplementedError extends AppError {
  constructor(message = 'This endpoint is not implemented yet') {
    super('NOT_IMPLEMENTED', message);
  }
}

export class StreamingUnavailableError extends AppError {
  constructor(message = 'The media gateway is currently unavailable') {
    super('STREAMING_UNAVAILABLE', message);
  }
}
