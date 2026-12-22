import { DateTime, IANAZone } from 'luxon';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../auth/password';
import { z } from './zod';

/** Reusable field schemas shared by all modules. */

export const uuidSchema = z.string().uuid();

/** `/:id`-style params: `idParams('siteId')` → `{ siteId: uuid }`. */
export function idParams<const K extends string>(...names: [K, ...K[]]) {
  const shape = Object.fromEntries(names.map((name) => [name, uuidSchema])) as Record<K, typeof uuidSchema>;
  return z.object(shape);
}

export const emailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((value) => value.toLowerCase())
  .openapi({ format: 'email', example: 'person@example.com' });

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters`)
  .openapi({ format: 'password', example: 'correct-horse-battery' });

/** IANA time zone, e.g. "Asia/Kolkata". */
export const timezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => IANAZone.isValidZone(value), 'Must be a valid IANA time zone')
  .openapi({ example: 'Asia/Kolkata' });

/**
 * Dates and timestamps are accepted for these years only. Far outside them the local-time
 * arithmetic stops being meaningful (year 0 and 1 cannot be shifted by a time-zone offset
 * without leaving the range a timestamp can hold), and no attendance or HR record lives there.
 */
export const MIN_SUPPORTED_YEAR = 1900;
export const MAX_SUPPORTED_YEAR = 2999;
const SUPPORTED_RANGE_MESSAGE = `Must be between ${MIN_SUPPORTED_YEAR}-01-01 and ${MAX_SUPPORTED_YEAR}-12-31`;

/** True when an ISO date or timestamp (both start with the four-digit year) is inside the supported years. */
function isInSupportedYears(value: string): boolean {
  const year = Number(value.slice(0, 4));
  return year >= MIN_SUPPORTED_YEAR && year <= MAX_SUPPORTED_YEAR;
}

/** Calendar date `YYYY-MM-DD`. */
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a date in YYYY-MM-DD format')
  .refine((value) => DateTime.fromISO(value, { zone: 'utc' }).isValid, 'Must be a valid calendar date')
  .refine(isInSupportedYears, SUPPORTED_RANGE_MESSAGE)
  .openapi({ format: 'date', example: '2026-11-30' });

/** Local wall-clock time `HH:mm`. */
export const localTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time in HH:mm format')
  .openapi({ example: '09:00' });

/** ISO 8601 timestamp with offset, parsed to a Date. */
export const isoDateTimeSchema = z
  .string()
  .datetime({ offset: true })
  .refine(isInSupportedYears, SUPPORTED_RANGE_MESSAGE)
  .transform((value) => new Date(value))
  .openapi({ format: 'date-time', example: '2026-11-30T08:30:00.000Z' });

/** ISO 8601 timestamp with offset, normalized to a UTC ISO string. */
export const instantSchema = z
  .string()
  .datetime({ offset: true })
  .refine(isInSupportedYears, SUPPORTED_RANGE_MESSAGE)
  .transform((value) => new Date(value).toISOString())
  .openapi({ format: 'date-time', example: '2026-11-30T03:30:00.000Z' });

/**
 * A `from` / `to` filter: a calendar date (YYYY-MM-DD, taken in the organization timezone) or an
 * ISO 8601 timestamp with offset. The value stays a string; each module resolves it.
 */
export const dateOrDateTimeSchema = z
  .string()
  .trim()
  .refine(
    (value) =>
      (/^\d{4}-\d{2}-\d{2}$/.test(value) && DateTime.fromISO(value, { zone: 'utc' }).isValid) ||
      z.string().datetime({ offset: true }).safeParse(value).success,
    'Must be a date (YYYY-MM-DD) or an ISO 8601 timestamp',
  )
  .refine(isInSupportedYears, SUPPORTED_RANGE_MESSAGE)
  .openapi({ example: '2026-11-30' });

/** Response-side timestamp (ISO 8601 UTC string). */
export const timestampSchema = z.string().datetime().openapi({ example: '2026-11-30T08:30:00.000Z' });

/** A JSON object with free-form content (audit and attendance-event metadata). */
export const jsonObjectSchema = z.record(z.string(), z.unknown());

/** Stored JSON as a `jsonObjectSchema` value: objects pass, anything else is wrapped, null stays null. */
export function toJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return { value };
}
