import { z } from 'zod';

/**
 * Environment contract. Parsed once at boot by `src/config/index.ts`; the process
 * refuses to start when anything is missing or unsafe (fail fast).
 */

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().optional());

const booleanFlag = (defaultValue: boolean) =>
  z.preprocess(
    emptyToUndefined,
    z
      .enum(['true', 'false', '1', '0'])
      .default(defaultValue ? 'true' : 'false')
      .transform((v) => v === 'true' || v === '1'),
  );

const integer = (defaultValue: number, min: number, max: number) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).max(max).default(defaultValue));

const urlString = z.string().trim().url();

const csvList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const originList = z
  .string()
  .trim()
  .min(1)
  .transform((value, ctx) => {
    const origins = csvList(value);
    for (const origin of origins) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(origin);
      } catch {
        parsed = null;
      }
      // Exact origins only: scheme://host[:port] — no path, no wildcard.
      if (!parsed || parsed.origin !== origin || !/^https?:$/.test(parsed.protocol) || origin.includes('*')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `"${origin}" is not an exact origin (expected e.g. https://app.example.com)`,
        });
        return z.NEVER;
      }
    }
    if (origins.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at least one origin is required' });
      return z.NEVER;
    }
    return origins;
  });

const CIDR_V4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}\/(3[0-2]|[12]?\d)$/;
const CIDR_V6 = /^[0-9a-fA-F:]+\/(12[0-8]|1[01]\d|\d?\d)$/;

const cidrList = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .default('')
    .transform((value, ctx) => {
      const cidrs = csvList(value);
      for (const cidr of cidrs) {
        if (!CIDR_V4.test(cidr) && !CIDR_V6.test(cidr)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${cidr}" is not a valid CIDR` });
          return z.NEVER;
        }
      }
      return cidrs;
    }),
);

const iceServerSchema = z.object({
  urls: z.array(z.string().min(1)).min(1),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export type IceServer = z.infer<typeof iceServerSchema>;

const iceServers = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .default('[]')
    .transform((value, ctx) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be a JSON array' });
        return z.NEVER;
      }
      const result = z.array(iceServerSchema).safeParse(parsed);
      if (!result.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'must be a JSON array of { urls: string[], username?, credential? }',
        });
        return z.NEVER;
      }
      return result.data;
    }),
);

/** `false` | hop count | express trust-proxy expression (e.g. "loopback, 10.0.0.0/8"). */
const trustProxy = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .default('false')
    .transform((value): boolean | number | string => {
      if (value === 'false' || value === '0') return false;
      // "true" would trust every hop (client-controlled X-Forwarded-For); treat it as exactly one proxy.
      if (value === 'true') return 1;
      if (/^\d+$/.test(value)) return Number(value);
      return value;
    }),
);

const base64Key = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const buffer = Buffer.from(value, 'base64');
    if (buffer.length !== 32 || buffer.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'must be base64 of exactly 32 bytes' });
      return z.NEVER;
    }
    return buffer;
  });

const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(['development', 'test', 'production']).default('development'),
  ),
  PORT: integer(4000, 0, 65535),
  APP_ORIGIN: originList,
  DATABASE_URL: z
    .string()
    .trim()
    .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string'),
  REDIS_URL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL')
      .optional(),
  ),
  AUTH_ACCESS_SECRET: z.string().min(16, 'must be at least 16 characters'),
  AUTH_REFRESH_SECRET: z.string().min(16, 'must be at least 16 characters'),
  COOKIE_DOMAIN: optionalString,
  COOKIE_SECURE: booleanFlag(false),
  TRUST_PROXY: trustProxy,
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  ),
  ENCRYPTION_ACTIVE_KEY_VERSION: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(9999).optional(),
  ),
  STREAMING_ENABLED: booleanFlag(false),
  MEDIAMTX_CONTROL_URL: z.preprocess(emptyToUndefined, urlString.default('http://127.0.0.1:9997')),
  MEDIAMTX_WEBRTC_PUBLIC_URL: z.preprocess(emptyToUndefined, urlString.default('http://localhost:8889')),
  MEDIAMTX_AUTH_SHARED_SECRET: optionalString,
  STREAM_SESSION_TTL_SECONDS: integer(300, 30, 3600),
  CAMERA_ALLOWED_CIDRS: cidrList,
  CAMERA_HEALTH_INTERVAL_SECONDS: integer(60, 10, 86_400),
  WEBRTC_ICE_SERVERS: iceServers,
  // Tunables (not secrets) — sensible defaults, overridable per environment.
  RATE_LIMIT_LOGIN_MAX: integer(20, 1, 100_000),
  RATE_LIMIT_LOGIN_WINDOW_SECONDS: integer(900, 1, 86_400),
});

export type Config = Readonly<
  Omit<z.infer<typeof envSchema>, 'ENCRYPTION_ACTIVE_KEY_VERSION'> & {
    /** Decoded AES-256 keys by version (ENCRYPTION_KEY_V1, ENCRYPTION_KEY_V2, …). */
    ENCRYPTION_KEYS: ReadonlyMap<number, Buffer>;
    /** Version used for new ciphertexts (ENCRYPTION_ACTIVE_KEY_VERSION, default = highest). */
    ENCRYPTION_ACTIVE_KEY_VERSION: number;
    isProduction: boolean;
    isTest: boolean;
  }
>;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const PLACEHOLDER_PATTERN =
  /replace|change[-_ ]?me|changeme|placeholder|example|secret-manager|dev-only|insecure/i;
const MIN_PRODUCTION_SECRET_LENGTH = 32;

const MIN_DISTINCT_KEY_BYTES = 16;

/**
 * A key that was typed rather than generated: one repeated byte (the all-zero sample key), a
 * short repeating pattern, or 32 characters of text used as the key bytes — a passphrase has a
 * small fraction of the entropy of 32 random bytes. Random keys practically never look like
 * this: 32 random bytes are all printable ASCII with probability 10^-14 and have fewer than 16
 * distinct values with probability below 10^-15.
 */
function isLoopbackUrl(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isWeakKey(key: Buffer): boolean {
  const isText = key.every((byte) => byte >= 0x20 && byte <= 0x7e);
  return isText || new Set(key).size < MIN_DISTINCT_KEY_BYTES;
}

function collectEncryptionKeys(env: NodeJS.ProcessEnv, problems: string[]): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const [name, raw] of Object.entries(env)) {
    const match = /^ENCRYPTION_KEY_V(\d+)$/.exec(name);
    if (!match || raw === undefined || raw.trim() === '') continue;
    const version = Number(match[1]);
    if (version < 1) {
      problems.push(`${name}: key versions start at 1`);
      continue;
    }
    const parsed = base64Key.safeParse(raw);
    if (!parsed.success) {
      problems.push(`${name}: ${parsed.error.issues[0]?.message ?? 'invalid key'}`);
      continue;
    }
    keys.set(version, parsed.data);
  }
  if (!keys.has(1) && keys.size === 0) {
    problems.push('ENCRYPTION_KEY_V1: required (base64 of 32 random bytes)');
  }
  return keys;
}

/** Parses and validates an environment. Throws {@link ConfigError} listing every problem. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push(`${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
  }
  const keys = collectEncryptionKeys(env, problems);
  if (!parsed.success) throw new ConfigError(problems);

  const values = parsed.data;
  const highestVersion = keys.size > 0 ? Math.max(...keys.keys()) : 1;
  const activeVersion = values.ENCRYPTION_ACTIVE_KEY_VERSION ?? highestVersion;
  if (keys.size > 0 && !keys.has(activeVersion)) {
    problems.push(
      `ENCRYPTION_ACTIVE_KEY_VERSION: ENCRYPTION_KEY_V${activeVersion} is not defined (available: ${[...keys.keys()].join(', ')})`,
    );
  }

  if (values.AUTH_ACCESS_SECRET === values.AUTH_REFRESH_SECRET) {
    problems.push('AUTH_REFRESH_SECRET: must differ from AUTH_ACCESS_SECRET');
  }

  if (values.STREAMING_ENABLED && !values.MEDIAMTX_AUTH_SHARED_SECRET) {
    problems.push('MEDIAMTX_AUTH_SHARED_SECRET: required when STREAMING_ENABLED=true');
  }

  if (values.NODE_ENV === 'production') {
    const secrets: Array<[string, string | undefined]> = [
      ['AUTH_ACCESS_SECRET', values.AUTH_ACCESS_SECRET],
      ['AUTH_REFRESH_SECRET', values.AUTH_REFRESH_SECRET],
    ];
    if (values.STREAMING_ENABLED) {
      secrets.push(['MEDIAMTX_AUTH_SHARED_SECRET', values.MEDIAMTX_AUTH_SHARED_SECRET]);
    }
    for (const [name, value] of secrets) {
      if (!value) continue;
      if (value.length < MIN_PRODUCTION_SECRET_LENGTH) {
        problems.push(`${name}: must be at least ${MIN_PRODUCTION_SECRET_LENGTH} characters in production`);
      }
      if (PLACEHOLDER_PATTERN.test(value)) {
        problems.push(`${name}: looks like a placeholder value; generate a real secret for production`);
      }
    }
    if (!values.COOKIE_SECURE) {
      problems.push('COOKIE_SECURE: must be true in production');
    }
    // Behind a reverse proxy the default (false) makes every client share the proxy's address:
    // one per-IP rate-limit bucket for everybody and the proxy in audit rows. Make it a decision.
    if (env.TRUST_PROXY === undefined || env.TRUST_PROXY.trim() === '') {
      problems.push(
        'TRUST_PROXY: must be set explicitly in production ("1" behind one reverse proxy, "false" when the API is exposed directly)',
      );
    }
    for (const [version, key] of keys) {
      if (isWeakKey(key)) {
        problems.push(`ENCRYPTION_KEY_V${version}: placeholder/weak key is not allowed in production`);
      }
    }
    for (const origin of values.APP_ORIGIN) {
      if (!origin.startsWith('https://')) {
        problems.push(`APP_ORIGIN: "${origin}" must use https in production`);
      }
    }
    // Whatever this list admits, the media gateway will open RTSP connections to — with the
    // stored camera credentials. A catch-all entry admits the internet and every internal network.
    for (const cidr of values.CAMERA_ALLOWED_CIDRS) {
      if (cidr.endsWith('/0')) {
        problems.push(
          `CAMERA_ALLOWED_CIDRS: "${cidr}" allows every address; list the camera networks in production`,
        );
      }
    }
    // The browser sends the stream token as a bearer credential to this URL: never in clear
    // text over a network. (Loopback stays allowed — nothing leaves the machine there.)
    const streamUrl = values.MEDIAMTX_WEBRTC_PUBLIC_URL;
    if (values.STREAMING_ENABLED && !streamUrl.startsWith('https://') && !isLoopbackUrl(streamUrl)) {
      problems.push('MEDIAMTX_WEBRTC_PUBLIC_URL: must use https in production');
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    ...values,
    ENCRYPTION_KEYS: keys,
    ENCRYPTION_ACTIVE_KEY_VERSION: activeVersion,
    isProduction: values.NODE_ENV === 'production',
    isTest: values.NODE_ENV === 'test',
  });
}
