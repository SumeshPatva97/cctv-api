import { addDays, isoWeekday, zonedInstant, type IsoDate } from '../../common/utils/dates';
import { z } from '../../common/validation';

/**
 * Pure shift rules (no I/O). Shared by shifts, employees, attendance, dashboard and reports.
 *
 * A shift is a local wall-clock window. When `endLocalTime <= startLocalTime` it is an overnight
 * shift that ends on the next local day; it is keyed by — and its work date is — the START day.
 */

export const BREAK_TYPES = ['MEAL', 'REST', 'OTHER'] as const;
export type BreakTypeValue = (typeof BREAK_TYPES)[number];

export const breakPolicySchema = z
  .object({
    paidBreakTypes: z
      .array(z.enum(BREAK_TYPES))
      .max(BREAK_TYPES.length)
      .transform((types) => [...new Set(types)]),
    paidBreakMinutesCap: z.number().int().min(0).max(1440).nullable(),
  })
  .strict();
export type BreakPolicy = { paidBreakTypes: BreakTypeValue[]; paidBreakMinutesCap: number | null };

export const DEFAULT_BREAK_POLICY: BreakPolicy = { paidBreakTypes: [], paidBreakMinutesCap: null };

/** Reads the stored JSON defensively; anything invalid falls back to "every break is deducted". */
export function parseBreakPolicy(raw: unknown): BreakPolicy {
  const parsed = breakPolicySchema.safeParse(raw);
  return parsed.success ? parsed.data : { ...DEFAULT_BREAK_POLICY };
}

export type ShiftTimes = { startLocalTime: string; endLocalTime: string };
export type ShiftSchedule = ShiftTimes & { workDays: readonly number[]; lateGraceMinutes: number };

const toMinutes = (localTime: string): number => {
  const [hours = 0, minutes = 0] = localTime.split(':').map(Number);
  return hours * 60 + minutes;
};

export function isOvernight(shift: ShiftTimes): boolean {
  return toMinutes(shift.endLocalTime) <= toMinutes(shift.startLocalTime);
}

/** Nominal (wall-clock) length of the shift in minutes; DST shifts of the real day are ignored. */
export function scheduledMinutes(shift: ShiftTimes): number {
  const length = toMinutes(shift.endLocalTime) - toMinutes(shift.startLocalTime);
  return length > 0 ? length : length + 24 * 60;
}

/** True when the shift applies on that calendar date (the shift START day). */
export function isScheduledOn(shift: Pick<ShiftSchedule, 'workDays'>, date: IsoDate): boolean {
  return shift.workDays.includes(isoWeekday(date));
}

/** The real instants at which the shift that STARTS on `date` begins and ends in `zone`. */
export function shiftWindow(shift: ShiftTimes, date: IsoDate, zone: string): { start: Date; end: Date } {
  const endDate = isOvernight(shift) ? addDays(date, 1) : date;
  return {
    start: zonedInstant(date, shift.startLocalTime, zone),
    end: zonedInstant(endDate, shift.endLocalTime, zone),
  };
}
