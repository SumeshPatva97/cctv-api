import { addDays, localDateOf, type IsoDate } from '../../common/utils/dates';
import {
  isOvernight,
  isScheduledOn,
  shiftWindow,
  type BreakPolicy,
  type BreakTypeValue,
  type ShiftSchedule,
} from '../shifts/shifts.rules';

/**
 * The attendance rules of docs/API-CONTRACT.md §6 as pure functions: no database, no clock,
 * no HTTP. Every write path (employee actions, corrections, admin adjustments, the seed) goes
 * through these, so stored totals cannot drift from the rules.
 */

export type AttendanceState = 'NOT_STARTED' | 'WORKING' | 'ON_BREAK' | 'COMPLETED';
export type AttendanceAction = 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_START' | 'BREAK_END';

export type RuleShift = ShiftSchedule & { breakPolicy: BreakPolicy };
export type RuleBreak = { breakType: BreakTypeValue; startedAt: Date; endedAt: Date | null };
export type RuleSession = {
  startedAt: Date;
  endedAt: Date | null;
  voidedAt: Date | null;
  breaks: readonly RuleBreak[];
};

/** A client clock further than this from the server clock flags the day for review. */
export const CLOCK_SKEW_FLAG_SECONDS = 5 * 60;
/** A session longer than this is flagged at check-out (probably a forgotten check-out). */
export const LONG_SESSION_FLAG_SECONDS = 16 * 60 * 60;
/** Corrections may not create or stretch a session beyond this. */
export const MAX_SESSION_SECONDS = 24 * 60 * 60;

const secondsBetween = (start: Date, end: Date): number =>
  Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000));

// ───────────────────────── work date ─────────────────────────

/**
 * The work date an instant belongs to: its local calendar date in the employee's zone — unless
 * the PREVIOUS local day is a scheduled day of an overnight shift and the instant falls before
 * that shift's end, in which case it belongs to the previous day (the shift start day).
 *
 * `shiftOn(date)` returns the shift assigned to the employee on that calendar date, if any.
 */
export function resolveWorkDate(input: {
  at: Date;
  zone: string;
  shiftOn: (date: IsoDate) => ShiftSchedule | null;
}): IsoDate {
  const localDate = localDateOf(input.at, input.zone);
  const previousDate = addDays(localDate, -1);
  const previousShift = input.shiftOn(previousDate);
  if (
    previousShift &&
    isOvernight(previousShift) &&
    isScheduledOn(previousShift, previousDate) &&
    input.at.getTime() < shiftWindow(previousShift, previousDate, input.zone).end.getTime()
  ) {
    return previousDate;
  }
  return localDate;
}

// ───────────────────────── lateness ─────────────────────────

/**
 * Late = on a scheduled day, the first check-in is later than shift start + grace.
 * `lateMinutes` is counted from the shift start (whole minutes) and is 0 when not late.
 */
export function computeLateness(input: {
  firstCheckInAt: Date | null;
  shift: ShiftSchedule | null;
  workDate: IsoDate;
  zone: string;
}): { isLate: boolean; lateMinutes: number } {
  const { firstCheckInAt, shift, workDate, zone } = input;
  if (!firstCheckInAt || !shift || !isScheduledOn(shift, workDate)) return { isLate: false, lateMinutes: 0 };
  const start = shiftWindow(shift, workDate, zone).start;
  const lateByMs = firstCheckInAt.getTime() - start.getTime();
  if (lateByMs <= shift.lateGraceMinutes * 60_000) return { isLate: false, lateMinutes: 0 };
  return { isLate: true, lateMinutes: Math.floor(lateByMs / 60_000) };
}

// ───────────────────────── breaks ─────────────────────────

/**
 * Break deduction under a shift's break policy. Breaks whose type is listed in `paidBreakTypes`
 * are paid (not deducted) up to `paidBreakMinutesCap` per day (null = no cap); everything else is
 * deducted. Without a shift (policy null) every break is deducted.
 */
export function computeBreakDeduction(
  breaks: ReadonlyArray<{ breakType: BreakTypeValue; seconds: number }>,
  policy: BreakPolicy | null,
): { breakSeconds: number; deductedBreakSeconds: number } {
  const breakSeconds = breaks.reduce((sum, item) => sum + item.seconds, 0);
  if (!policy) return { breakSeconds, deductedBreakSeconds: breakSeconds };

  const paidCandidate = breaks
    .filter((item) => policy.paidBreakTypes.includes(item.breakType))
    .reduce((sum, item) => sum + item.seconds, 0);
  const paid =
    policy.paidBreakMinutesCap === null
      ? paidCandidate
      : Math.min(paidCandidate, policy.paidBreakMinutesCap * 60);
  return { breakSeconds, deductedBreakSeconds: breakSeconds - paid };
}

// ───────────────────────── day totals ─────────────────────────

export type DayTotals = {
  /** IN_PROGRESS while a non-voided session is open. */
  status: 'IN_PROGRESS' | 'COMPLETED';
  firstCheckInAt: Date | null;
  lastCheckOutAt: Date | null;
  isLate: boolean;
  lateMinutes: number;
  grossWorkSeconds: number;
  breakSeconds: number;
  deductedBreakSeconds: number;
  netWorkSeconds: number;
};

/**
 * Totals of one attendance day from its sessions and breaks.
 *
 * Stored totals (`liveAt` omitted) count only COMPLETED, non-voided sessions and the completed
 * breaks inside them — an open session contributes nothing until it ends.
 * Live totals (`liveAt` given) additionally count the running session, and a running break, up to
 * that instant.
 *   gross = Σ session durations;  net = gross − deducted breaks (never negative).
 */
export function computeDayTotals(input: {
  sessions: readonly RuleSession[];
  shift: RuleShift | null;
  workDate: IsoDate;
  zone: string;
  liveAt?: Date;
}): DayTotals {
  const active = input.sessions.filter((session) => session.voidedAt === null);
  const liveAt = input.liveAt;

  let grossWorkSeconds = 0;
  const countedBreaks: Array<{ breakType: BreakTypeValue; seconds: number }> = [];
  let firstCheckInAt: Date | null = null;
  let lastCheckOutAt: Date | null = null;
  let hasOpenSession = false;

  for (const session of active) {
    if (!firstCheckInAt || session.startedAt < firstCheckInAt) firstCheckInAt = session.startedAt;
    if (session.endedAt === null) hasOpenSession = true;
    else if (!lastCheckOutAt || session.endedAt > lastCheckOutAt) lastCheckOutAt = session.endedAt;

    const sessionEnd = session.endedAt ?? liveAt ?? null;
    if (sessionEnd === null) continue; // open session, stored totals
    grossWorkSeconds += secondsBetween(session.startedAt, sessionEnd);
    for (const item of session.breaks) {
      const breakEnd = item.endedAt ?? liveAt ?? null;
      if (breakEnd === null) continue;
      countedBreaks.push({ breakType: item.breakType, seconds: secondsBetween(item.startedAt, breakEnd) });
    }
  }

  const { breakSeconds, deductedBreakSeconds } = computeBreakDeduction(
    countedBreaks,
    input.shift ? input.shift.breakPolicy : null,
  );
  const lateness = computeLateness({
    firstCheckInAt,
    shift: input.shift,
    workDate: input.workDate,
    zone: input.zone,
  });

  return {
    status: hasOpenSession ? 'IN_PROGRESS' : 'COMPLETED',
    firstCheckInAt,
    lastCheckOutAt,
    ...lateness,
    grossWorkSeconds,
    breakSeconds,
    deductedBreakSeconds: Math.min(deductedBreakSeconds, grossWorkSeconds),
    netWorkSeconds: Math.max(0, grossWorkSeconds - deductedBreakSeconds),
  };
}

// ───────────────────────── state machine ─────────────────────────

/**
 * NOT_STARTED → WORKING ⇄ ON_BREAK, WORKING → COMPLETED, COMPLETED → WORKING.
 * (ON_BREAK → COMPLETED is reached by checking out, which ends the break at the same instant.)
 */
export function deriveState(input: {
  hasOpenSession: boolean;
  hasOpenBreak: boolean;
  /** The current work date already has at least one completed, non-voided session. */
  hasCompletedSessionToday: boolean;
}): AttendanceState {
  if (input.hasOpenSession) return input.hasOpenBreak ? 'ON_BREAK' : 'WORKING';
  return input.hasCompletedSessionToday ? 'COMPLETED' : 'NOT_STARTED';
}

const ALLOWED: Record<AttendanceState, AttendanceAction[]> = {
  NOT_STARTED: ['CHECK_IN'],
  WORKING: ['CHECK_OUT', 'BREAK_START'],
  ON_BREAK: ['CHECK_OUT', 'BREAK_END'],
  COMPLETED: ['CHECK_IN'],
};

export function allowedActions(state: AttendanceState): AttendanceAction[] {
  return [...ALLOWED[state]];
}

/** User-readable reason why `action` is not possible in `state` (null when it is allowed). */
export function transitionError(state: AttendanceState, action: AttendanceAction): string | null {
  if (ALLOWED[state].includes(action)) return null;
  switch (action) {
    case 'CHECK_IN':
      return state === 'ON_BREAK'
        ? 'You are on a break in an open work session; end the break or check out first'
        : 'You are already checked in';
    case 'CHECK_OUT':
      return 'You are not checked in';
    case 'BREAK_START':
      return state === 'ON_BREAK' ? 'You are already on a break' : 'You must be checked in to start a break';
    case 'BREAK_END':
      return 'You are not on a break';
  }
}

// ───────────────────────── review flags ─────────────────────────

/** Absolute client/server clock difference in seconds when it is large enough to flag; else null. */
export function clockSkewToFlag(clientTime: Date | null | undefined, serverTime: Date): number | null {
  if (!clientTime) return null;
  const skew = Math.abs(Math.round((clientTime.getTime() - serverTime.getTime()) / 1000));
  return skew > CLOCK_SKEW_FLAG_SECONDS ? skew : null;
}

export function isLongSession(startedAt: Date, endedAt: Date): boolean {
  return secondsBetween(startedAt, endedAt) > LONG_SESSION_FLAG_SECONDS;
}

/** Appends a reason to a day's flag text without repeating it. */
export function mergeFlagReason(existing: string | null, reason: string): string {
  if (!existing) return reason;
  const parts = existing.split('; ');
  return parts.includes(reason) ? existing : [...parts, reason].join('; ');
}

// ───────────────────────── correction rules ─────────────────────────

export type RuleViolation = {
  code: 'FUTURE_TIME' | 'END_NOT_AFTER_START' | 'TOO_LONG' | 'OVERLAP' | 'BREAK_OUTSIDE_SESSION';
  path: string;
  message: string;
};

export type Interval = { start: Date; end: Date | null };

/** Half-open interval overlap; an open interval (`end` null) extends to infinity. */
export function intervalsOverlap(a: Interval, b: Interval): boolean {
  const aEnd = a.end ? a.end.getTime() : Number.POSITIVE_INFINITY;
  const bEnd = b.end ? b.end.getTime() : Number.POSITIVE_INFINITY;
  return a.start.getTime() < bEnd && b.start.getTime() < aEnd;
}

/**
 * Rules for a session as it would be after a correction: no time in the future, end after
 * start, at most 24 hours, no overlap with the employee's other non-voided sessions, and every
 * break still inside the session.
 */
export function validateSessionChange(input: {
  session: Interval;
  otherSessions: readonly Interval[];
  breaks: readonly Interval[];
  now: Date;
}): RuleViolation[] {
  const { session, now } = input;
  const violations: RuleViolation[] = [];

  if (session.start.getTime() > now.getTime()) {
    violations.push({
      code: 'FUTURE_TIME',
      path: 'change.startedAt',
      message: 'Start time must not be in the future',
    });
  }
  if (session.end) {
    if (session.end.getTime() > now.getTime()) {
      violations.push({
        code: 'FUTURE_TIME',
        path: 'change.endedAt',
        message: 'End time must not be in the future',
      });
    }
    if (session.end.getTime() <= session.start.getTime()) {
      violations.push({
        code: 'END_NOT_AFTER_START',
        path: 'change.endedAt',
        message: 'End time must be after the start time',
      });
    } else if (secondsBetween(session.start, session.end) > MAX_SESSION_SECONDS) {
      violations.push({
        code: 'TOO_LONG',
        path: 'change.endedAt',
        message: 'A work session cannot be longer than 24 hours',
      });
    }
  }
  if (input.otherSessions.some((other) => intervalsOverlap(session, other))) {
    violations.push({
      code: 'OVERLAP',
      path: 'change.startedAt',
      message: 'The session would overlap another work session of this employee',
    });
  }
  const sessionEnd = session.end ?? now;
  for (const item of input.breaks) {
    const breakEnd = item.end ?? now;
    if (item.start.getTime() < session.start.getTime() || breakEnd.getTime() > sessionEnd.getTime()) {
      violations.push({
        code: 'BREAK_OUTSIDE_SESSION',
        path: 'change',
        message: 'A break would fall outside the work session; adjust the break first',
      });
      break;
    }
  }
  return violations;
}

/** Rules for a break as it would be after a correction. */
export function validateBreakChange(input: {
  breakInterval: Interval;
  session: Interval;
  otherBreaks: readonly Interval[];
  now: Date;
}): RuleViolation[] {
  const { breakInterval, session, now } = input;
  const violations: RuleViolation[] = [];

  if (breakInterval.start.getTime() > now.getTime()) {
    violations.push({
      code: 'FUTURE_TIME',
      path: 'change.startedAt',
      message: 'Start time must not be in the future',
    });
  }
  if (breakInterval.end) {
    if (breakInterval.end.getTime() > now.getTime()) {
      violations.push({
        code: 'FUTURE_TIME',
        path: 'change.endedAt',
        message: 'End time must not be in the future',
      });
    }
    if (breakInterval.end.getTime() <= breakInterval.start.getTime()) {
      violations.push({
        code: 'END_NOT_AFTER_START',
        path: 'change.endedAt',
        message: 'End time must be after the start time',
      });
    }
  }
  const sessionEnd = session.end ?? now;
  const breakEnd = breakInterval.end ?? now;
  if (
    breakInterval.start.getTime() < session.start.getTime() ||
    breakEnd.getTime() > sessionEnd.getTime() ||
    (breakInterval.end === null && session.end !== null)
  ) {
    violations.push({
      code: 'BREAK_OUTSIDE_SESSION',
      path: 'change',
      message: 'The break must stay inside its work session',
    });
  }
  if (input.otherBreaks.some((other) => intervalsOverlap(breakInterval, other))) {
    violations.push({
      code: 'OVERLAP',
      path: 'change.startedAt',
      message: 'The break would overlap another break of the same session',
    });
  }
  return violations;
}
