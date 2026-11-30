/**
 * Failure talking to the media gateway. The message is always one of the fixed texts below —
 * it never contains anything the gateway sent back (its error bodies can echo an RTSP URL with
 * the camera password), so a GatewayError is safe to log.
 */
export type GatewayErrorKind =
  /** Streaming is switched off (STREAMING_ENABLED=false): no call was made. */
  | 'disabled'
  /** Connection refused, DNS failure, timeout, or a 5xx answer. */
  | 'unavailable'
  /** The gateway (i.e. our own auth hook) refused the control credentials. */
  | 'unauthorized'
  /** The gateway rejected the request as invalid (400). */
  | 'rejected'
  /** The answer could not be understood. */
  | 'protocol';

const MESSAGES: Record<GatewayErrorKind, string> = {
  disabled: 'streaming is disabled',
  unavailable: 'media gateway is unreachable',
  unauthorized: 'media gateway refused the control credentials',
  rejected: 'media gateway rejected the request',
  protocol: 'media gateway returned an unexpected answer',
};

export class GatewayError extends Error {
  readonly kind: GatewayErrorKind;
  /** Control API operation, e.g. "paths.replace" — never a URL or a body. */
  readonly operation: string;
  /** HTTP status of the gateway answer, when there was one. */
  readonly status: number | null;

  constructor(kind: GatewayErrorKind, operation: string, status: number | null = null) {
    super(`${MESSAGES[kind]} (${operation}${status === null ? '' : `, HTTP ${status}`})`);
    this.name = 'GatewayError';
    this.kind = kind;
    this.operation = operation;
    this.status = status;
  }
}

export function isGatewayError(error: unknown): error is GatewayError {
  return error instanceof GatewayError;
}
