import { DateTime } from 'luxon';

/**
 * Calendar-date helpers. A "local date" is a `YYYY-MM-DD` string; PostgreSQL `date` columns
 * travel through Prisma as a JS Date at UTC midnight of that calendar day.
 */

export type IsoDate = string;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): boolean {
  return ISO_DATE.test(value) && DateTime.fromISO(value, { zone: 'utc' }).isValid;
}

/** `date` column value → `YYYY-MM-DD`. */
export function dbDateToIso(value: Date): IsoDate {
  return value.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` → value for a `date` column (UTC midnight). */
export function isoToDbDate(value: IsoDate): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** The calendar date of an instant in an IANA zone. */
export function localDateOf(instant: Date, zone: string): IsoDate {
  return DateTime.fromJSDate(instant, { zone }).toISODate() as IsoDate;
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return DateTime.fromISO(date, { zone: 'utc' }).plus({ days }).toISODate() as IsoDate;
}

/** ISO weekday of a calendar date: 1 = Monday … 7 = Sunday. */
export function isoWeekday(date: IsoDate): number {
  return DateTime.fromISO(date, { zone: 'utc' }).weekday;
}

/** Number of calendar days from `from` to `to`, inclusive (0 when `to` < `from`). */
export function daysInclusive(from: IsoDate, to: IsoDate): number {
  const diff = DateTime.fromISO(to, { zone: 'utc' }).diff(
    DateTime.fromISO(from, { zone: 'utc' }),
    'days',
  ).days;
  return diff < 0 ? 0 : Math.round(diff) + 1;
}

/**
 * The instant of a local wall-clock time (`HH:mm`) on a calendar date in a zone.
 * DST: a time skipped by a spring-forward gap resolves to the same wall time shifted forward by
 * the gap (02:30 → 03:30); a time repeated by a fall-back overlap resolves to its second occurrence
 * (standard time) — the same choices PostgreSQL makes for `timestamp AT TIME ZONE`.
 */
export function zonedInstant(date: IsoDate, localTime: string, zone: string): Date {
  const [hour = 0, minute = 0] = localTime.split(':').map(Number);
  const [year = 1970, month = 1, day = 1] = date.split('-').map(Number);
  return DateTime.fromObject({ year, month, day, hour, minute }, { zone }).toJSDate();
}

/**
 * Normalizes a `from` / `to` filter value — a calendar date or an ISO 8601 timestamp — to the
 * calendar date it denotes in `zone`.
 */
export function toLocalDate(value: string, zone: string): IsoDate {
  if (ISO_DATE.test(value)) return value;
  return localDateOf(new Date(value), zone);
}
