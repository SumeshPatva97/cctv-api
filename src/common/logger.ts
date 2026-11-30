import pino from 'pino';
import { config } from '../config';

const SENSITIVE_KEYS = [
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'token',
  'mfaToken',
  'accessToken',
  'refreshToken',
  'csrfToken',
  'secret',
  'mfaSecret',
  'authorization',
  'cookie',
  'credential',
  'credentials',
];

/** Paths removed from every log line. Pino wildcards match exactly one level, so list three depths. */
export const REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'req.headers["x-mediamtx-secret"]',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`]),
];

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'cctv-api', env: config.NODE_ENV },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  formatters: {
    level: (label) => ({ level: label }),
  },
});

export type Logger = typeof logger;
