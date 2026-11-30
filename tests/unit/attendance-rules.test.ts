import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  daysInclusive,
  dbDateToIso,
  isoToDbDate,
  isoWeekday,
  localDateOf,
  toLocalDate,
  zonedInstant,
} from '../../src/common/utils/dates';
import {
  allowedActions,
  clockSkewToFlag,
  computeBreakDeduction,
  computeDayTotals,
  computeLateness,
  deriveState,
  intervalsOverlap,
  isLongSession,
  mergeFlagReason,
  resolveWorkDate,
  transitionError,
  validateBreakChange,
  validateSessionChange,
  type RuleSession,
  type RuleShift,
} from '../../src/modules/attendance/attendance.rules';
import { escapeCsvCell, formatDuration, toCsv } from '../../src/modules/reports/csv';
import {
  isOvernight,
  isScheduledOn,
  parseBreakPolicy,
  scheduledMinutes,
  shiftWindow,
} from '../../src/modules/shifts/shifts.rules';

const KOLKATA = 'Asia/Kolkata';
const NEW_YORK = 'America/New_York';
const utc = (value: string) => new Date(value);

const dayShift: RuleShift = {
  startLocalTime: '09:00',
  endLocalTime: '18:00',
  workDays: [1, 2, 3, 4, 5],
  lateGraceMinutes: 10,
  breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 },
};
const nightShift: RuleShift = {
  startLocalTime: '22:00',
  endLocalTime: '06:00',
  workDays: [1, 2, 3, 4, 5],
  lateGraceMinutes: 10,
  breakPolicy: { paidBreakTypes: [], paidBreakMinutesCap: null },
};

describe('date helpers', () => {
  it('converts between date columns and ISO dates without timezone drift', () => {
    expect(dbDateToIso(isoToDbDate('2026-11-30'))).toBe('2026-11-30');
    expect(isoToDbDate('2026-03-08').toISOString()).toBe('2026-03-08T00:00:00.000Z');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(isoWeekday('2026-11-30')).toBe(1); // Monday
    expect(isoWeekday('2026-12-06')).toBe(7); // Sunday
    expect(daysInclusive('2026-11-01', '2026-11-30')).toBe(30);
    expect(daysInclusive('2026-11-30', '2026-11-30')).toBe(1);
    expect(daysInclusive('2026-11-30', '2026-11-29')).toBe(0);
  });

  it('localDateOf: the same instant is a different calendar date in different zones', () => {
    const instant = utc('2026-11-30T20:00:00.000Z');
    expect(localDateOf(instant, 'UTC')).toBe('2026-11-30');
    expect(localDateOf(instant, KOLKATA)).toBe('2026-12-01');
    expect(localDateOf(instant, NEW_YORK)).toBe('2026-11-30');
    expect(toLocalDate('2026-11-30', KOLKATA)).toBe('2026-11-30');
    expect(toLocalDate('2026-11-30T20:00:00.000Z', KOLKATA)).toBe('2026-12-01');
  });

  it('zonedInstant handles DST gaps and overlaps deterministically', () => {
    expect(zonedInstant('2026-11-30', '09:00', KOLKATA).toISOString()).toBe('2026-11-30T03:30:00.000Z');
    // Spring forward in New York: 02:30 on 2026-03-08 does not exist → 03:30 EDT (07:30Z).
    expect(zonedInstant('2026-03-08', '02:30', NEW_YORK).toISOString()).toBe('2026-03-08T07:30:00.000Z');
    // Fall back: 01:30 on 2026-11-01 happens twice → the second occurrence (EST, 06:30Z).
    expect(zonedInstant('2026-11-01', '01:30', NEW_YORK).toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });
});

describe('shift rules', () => {
  it('detects overnight shifts and their nominal length', () => {
    expect(isOvernight(dayShift)).toBe(false);
    expect(isOvernight(nightShift)).toBe(true);
    expect(scheduledMinutes(dayShift)).toBe(540);
    expect(scheduledMinutes(nightShift)).toBe(480);
    expect(scheduledMinutes({ startLocalTime: '23:30', endLocalTime: '00:15' })).toBe(45);
  });

  it('shiftWindow: an overnight shift ends on the next local day', () => {
    expect(shiftWindow(dayShift, '2026-11-30', KOLKATA)).toEqual({
      start: utc('2026-11-30T03:30:00.000Z'),
      end: utc('2026-11-30T12:30:00.000Z'),
    });
    expect(shiftWindow(nightShift, '2026-11-30', KOLKATA)).toEqual({
      start: utc('2026-11-30T16:30:00.000Z'),
      end: utc('2026-12-01T00:30:00.000Z'),
    });
    // Across the spring-forward night the real window is 7 hours, across fall-back 9 hours.
    const spring = shiftWindow(nightShift, '2026-03-07', NEW_YORK);
    expect((spring.end.getTime() - spring.start.getTime()) / 3_600_000).toBe(7);
    const fall = shiftWindow(nightShift, '2026-10-31', NEW_YORK);
    expect((fall.end.getTime() - fall.start.getTime()) / 3_600_000).toBe(9);
  });

  it('isScheduledOn uses ISO weekdays of the shift START day', () => {
    expect(isScheduledOn(dayShift, '2026-11-30')).toBe(true); // Monday
    expect(isScheduledOn(dayShift, '2026-12-05')).toBe(false); // Saturday
    expect(isScheduledOn({ workDays: [7] }, '2026-12-06')).toBe(true);
  });

  it('parseBreakPolicy falls back to "everything deducted" for invalid JSON', () => {
    expect(parseBreakPolicy({ paidBreakTypes: ['REST', 'REST'], paidBreakMinutesCap: 15 })).toEqual({
      paidBreakTypes: ['REST'],
      paidBreakMinutesCap: 15,
    });
    for (const bad of [null, 'x', {}, { paidBreakTypes: ['NAP'], paidBreakMinutesCap: null }, { paidBreakTypes: [], paidBreakMinutesCap: -5 }]) {
      expect(parseBreakPolicy(bad)).toEqual({ paidBreakTypes: [], paidBreakMinutesCap: null });
    }
  });
});

describe('resolveWorkDate', () => {
  const on = (shift: RuleShift | null) => () => shift;

  it('is the local calendar date for day shifts and without a shift', () => {
    expect(resolveWorkDate({ at: utc('2026-11-30T03:25:00.000Z'), zone: KOLKATA, shiftOn: on(dayShift) })).toBe('2026-11-30');
    expect(resolveWorkDate({ at: utc('2026-11-30T20:00:00.000Z'), zone: KOLKATA, shiftOn: on(null) })).toBe('2026-12-01');
    // Just after local midnight with a DAY shift: the new date.
    expect(resolveWorkDate({ at: utc('2026-11-30T18:35:00.000Z'), zone: KOLKATA, shiftOn: on(dayShift) })).toBe('2026-12-01');
  });

  it('belongs to the previous day while the previous day’s overnight shift is still running', () => {
    const resolve = (local: string) =>
      resolveWorkDate({ at: zonedInstant(local.slice(0, 10), local.slice(11), KOLKATA), zone: KOLKATA, shiftOn: on(nightShift) });
    expect(resolve('2026-11-30 21:50')).toBe('2026-11-30'); // before Monday's shift
    expect(resolve('2026-11-30 23:59')).toBe('2026-11-30');
    expect(resolve('2026-12-01 00:00')).toBe('2026-11-30'); // after midnight, Monday's shift
    expect(resolve('2026-12-01 05:59')).toBe('2026-11-30');
    expect(resolve('2026-12-01 06:00')).toBe('2026-12-01'); // the shift has ended
    expect(resolve('2026-12-01 22:30')).toBe('2026-12-01');
  });

  it('ignores the previous day when it was not a work day of the overnight shift', () => {
    // Sunday 2026-11-29 is not a work day → Monday 01:00 is Monday.
    expect(resolveWorkDate({ at: zonedInstant('2026-11-30', '01:00', KOLKATA), zone: KOLKATA, shiftOn: on(nightShift) })).toBe('2026-11-30');
    // Friday 2026-12-04 is → Saturday 01:00 is still Friday's shift.
    expect(resolveWorkDate({ at: zonedInstant('2026-12-05', '01:00', KOLKATA), zone: KOLKATA, shiftOn: on(nightShift) })).toBe('2026-12-04');
  });

  it('asks for the shift assigned on the PREVIOUS date (assignments are date-effective)', () => {
    const asked: string[] = [];
    const result = resolveWorkDate({
      at: zonedInstant('2026-12-01', '03:00', KOLKATA),
      zone: KOLKATA,
      shiftOn: (date) => {
        asked.push(date);
        return date === '2026-11-30' ? nightShift : dayShift; // switched to days from 1 Dec
      },
    });
    expect(asked).toEqual(['2026-11-30']);
    expect(result).toBe('2026-11-30');
  });
});

describe('computeLateness', () => {
  const late = (checkIn: string, shift: RuleShift | null = dayShift, workDate = '2026-11-30') =>
    computeLateness({ firstCheckInAt: zonedInstant(checkIn.slice(0, 10), checkIn.slice(11), KOLKATA), shift, workDate, zone: KOLKATA });

  it('applies the grace period and counts minutes from the shift start', () => {
    expect(late('2026-11-30 08:00')).toEqual({ isLate: false, lateMinutes: 0 });
    expect(late('2026-11-30 09:10')).toEqual({ isLate: false, lateMinutes: 0 });
    expect(late('2026-11-30 09:11')).toEqual({ isLate: true, lateMinutes: 11 });
    expect(late('2026-11-30 13:00')).toEqual({ isLate: true, lateMinutes: 240 });
  });

  it('is never late without a shift, without a check-in or on a non-work day', () => {
    expect(late('2026-11-30 12:00', null)).toEqual({ isLate: false, lateMinutes: 0 });
    expect(late('2026-12-05 12:00', dayShift, '2026-12-05')).toEqual({ isLate: false, lateMinutes: 0 });
    expect(computeLateness({ firstCheckInAt: null, shift: dayShift, workDate: '2026-11-30', zone: KOLKATA })).toEqual({
      isLate: false,
      lateMinutes: 0,
    });
  });

  it('overnight: arriving after midnight is measured against yesterday’s 22:00', () => {
    expect(late('2026-12-01 00:30', nightShift, '2026-11-30')).toEqual({ isLate: true, lateMinutes: 150 });
    expect(late('2026-11-30 22:05', nightShift, '2026-11-30')).toEqual({ isLate: false, lateMinutes: 0 });
  });
});

describe('computeBreakDeduction', () => {
  const b = (breakType: 'MEAL' | 'REST' | 'OTHER', minutes: number) => ({ breakType, seconds: minutes * 60 });

  it('deducts everything without a policy (no shift)', () => {
    expect(computeBreakDeduction([b('REST', 10), b('MEAL', 30)], null)).toEqual({ breakSeconds: 2400, deductedBreakSeconds: 2400 });
    expect(computeBreakDeduction([], null)).toEqual({ breakSeconds: 0, deductedBreakSeconds: 0 });
  });

  it('paid types are free up to the cap; the cap is per day across all paid breaks', () => {
    const policy = { paidBreakTypes: ['REST' as const], paidBreakMinutesCap: 30 };
    expect(computeBreakDeduction([b('REST', 20)], policy).deductedBreakSeconds).toBe(0);
    expect(computeBreakDeduction([b('REST', 30)], policy).deductedBreakSeconds).toBe(0);
    expect(computeBreakDeduction([b('REST', 20), b('REST', 25)], policy).deductedBreakSeconds).toBe(15 * 60);
    expect(computeBreakDeduction([b('REST', 20), b('MEAL', 45), b('OTHER', 5)], policy)).toEqual({
      breakSeconds: 70 * 60,
      deductedBreakSeconds: 50 * 60,
    });
  });

  it('null cap = unlimited paid time; several paid types share the allowance', () => {
    expect(computeBreakDeduction([b('REST', 90), b('MEAL', 60)], { paidBreakTypes: ['REST', 'MEAL'], paidBreakMinutesCap: null }).deductedBreakSeconds).toBe(0);
    expect(computeBreakDeduction([b('REST', 20), b('MEAL', 20)], { paidBreakTypes: ['REST', 'MEAL'], paidBreakMinutesCap: 30 }).deductedBreakSeconds).toBe(600);
  });
});

describe('computeDayTotals', () => {
  const t = (time: string) => zonedInstant('2026-11-30', time, KOLKATA);
  const session = (start: string, end: string | null, breaks: RuleSession['breaks'] = [], voided = false): RuleSession => ({
    startedAt: t(start),
    endedAt: end ? t(end) : null,
    voidedAt: voided ? t('23:00') : null,
    breaks,
  });
  const totals = (sessions: RuleSession[], shift: RuleShift | null = dayShift, liveAt?: Date) =>
    computeDayTotals({ sessions, shift, workDate: '2026-11-30', zone: KOLKATA, liveAt });

  it('sums completed sessions and applies the break policy', () => {
    const result = totals([
      session('09:00', '13:00', [{ breakType: 'REST', startedAt: t('11:00'), endedAt: t('11:20') }]),
      session('14:00', '18:30', [{ breakType: 'MEAL', startedAt: t('15:00'), endedAt: t('15:30') }]),
    ]);
    expect(result).toEqual({
      status: 'COMPLETED',
      firstCheckInAt: t('09:00'),
      lastCheckOutAt: t('18:30'),
      isLate: false,
      lateMinutes: 0,
      grossWorkSeconds: 8.5 * 3600,
      breakSeconds: 50 * 60,
      deductedBreakSeconds: 30 * 60, // REST 20 min paid, MEAL 30 min deducted
      netWorkSeconds: 8.5 * 3600 - 30 * 60,
    });
  });

  it('stored totals ignore the open session and its breaks; live totals include them up to "now"', () => {
    const sessions = [
      session('09:20', '12:00'),
      session('13:00', null, [
        { breakType: 'MEAL', startedAt: t('14:00'), endedAt: t('14:30') },
        { breakType: 'REST', startedAt: t('16:00'), endedAt: null },
      ]),
    ];
    expect(totals(sessions)).toMatchObject({
      status: 'IN_PROGRESS',
      isLate: true,
      lateMinutes: 20,
      grossWorkSeconds: (2 * 60 + 40) * 60,
      breakSeconds: 0,
      netWorkSeconds: (2 * 60 + 40) * 60,
      lastCheckOutAt: t('12:00'),
    });
    const live = totals(sessions, dayShift, t('16:10'));
    expect(live).toMatchObject({
      status: 'IN_PROGRESS',
      grossWorkSeconds: (2 * 60 + 40 + 3 * 60 + 10) * 60,
      breakSeconds: 40 * 60, // 30 MEAL + 10 running REST
      deductedBreakSeconds: 30 * 60, // the REST minutes are paid
      netWorkSeconds: (2 * 60 + 40 + 3 * 60 + 10 - 30) * 60,
    });
  });

  it('voided sessions do not count at all; a day with only voided sessions is not attended', () => {
    expect(totals([session('09:00', '18:00', [], true), session('10:00', '11:00')])).toMatchObject({
      grossWorkSeconds: 3600,
      firstCheckInAt: t('10:00'),
      isLate: true,
      lateMinutes: 60,
    });
    expect(totals([session('09:00', '18:00', [], true)])).toEqual({
      status: 'COMPLETED',
      firstCheckInAt: null,
      lastCheckOutAt: null,
      isLate: false,
      lateMinutes: 0,
      grossWorkSeconds: 0,
      breakSeconds: 0,
      deductedBreakSeconds: 0,
      netWorkSeconds: 0,
    });
  });

  it('never produces negative values', () => {
    // A (corrupt) break longer than its session must not push net below zero.
    const result = totals([session('09:00', '09:10', [{ breakType: 'MEAL', startedAt: t('09:00'), endedAt: t('10:00') }])], null);
    expect(result.netWorkSeconds).toBe(0);
    expect(result.deductedBreakSeconds).toBeLessThanOrEqual(result.grossWorkSeconds);
  });
});

describe('state machine', () => {
  it('derives the state', () => {
    expect(deriveState({ hasOpenSession: false, hasOpenBreak: false, hasCompletedSessionToday: false })).toBe('NOT_STARTED');
    expect(deriveState({ hasOpenSession: true, hasOpenBreak: false, hasCompletedSessionToday: true })).toBe('WORKING');
    expect(deriveState({ hasOpenSession: true, hasOpenBreak: true, hasCompletedSessionToday: false })).toBe('ON_BREAK');
    expect(deriveState({ hasOpenSession: false, hasOpenBreak: false, hasCompletedSessionToday: true })).toBe('COMPLETED');
  });

  it('allows exactly the transitions of the contract', () => {
    expect(allowedActions('NOT_STARTED')).toEqual(['CHECK_IN']);
    expect(allowedActions('WORKING')).toEqual(['CHECK_OUT', 'BREAK_START']);
    expect(allowedActions('ON_BREAK')).toEqual(['CHECK_OUT', 'BREAK_END']);
    expect(allowedActions('COMPLETED')).toEqual(['CHECK_IN']);

    const states = ['NOT_STARTED', 'WORKING', 'ON_BREAK', 'COMPLETED'] as const;
    const actions = ['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END'] as const;
    for (const state of states) {
      for (const action of actions) {
        const allowed = allowedActions(state).includes(action);
        expect(transitionError(state, action) === null, `${state} → ${action}`).toBe(allowed);
        if (!allowed) expect(transitionError(state, action)).toMatch(/^You /);
      }
    }
  });
});

describe('review flags', () => {
  it('clock skew beyond five minutes in either direction', () => {
    const server = utc('2026-11-30T03:30:00.000Z');
    expect(clockSkewToFlag(null, server)).toBeNull();
    expect(clockSkewToFlag(utc('2026-11-30T03:34:59.000Z'), server)).toBeNull();
    expect(clockSkewToFlag(utc('2026-11-30T03:35:00.000Z'), server)).toBeNull(); // exactly 5 min is tolerated
    expect(clockSkewToFlag(utc('2026-11-30T03:35:01.000Z'), server)).toBe(301);
    expect(clockSkewToFlag(utc('2026-11-30T02:30:00.000Z'), server)).toBe(3600);
  });

  it('long sessions and reason merging', () => {
    const start = utc('2026-11-30T00:00:00.000Z');
    expect(isLongSession(start, utc('2026-11-30T16:00:00.000Z'))).toBe(false);
    expect(isLongSession(start, utc('2026-11-30T16:00:01.000Z'))).toBe(true);
    expect(mergeFlagReason(null, 'A')).toBe('A');
    expect(mergeFlagReason('A', 'B')).toBe('A; B');
    expect(mergeFlagReason('A; B', 'A')).toBe('A; B');
  });
});

describe('correction rules', () => {
  const now = utc('2026-12-02T06:30:00.000Z');
  const i = (start: string, end: string | null) => ({ start: utc(start), end: end ? utc(end) : null });

  it('intervalsOverlap is half-open and treats open intervals as unbounded', () => {
    expect(intervalsOverlap(i('2026-12-01T03:00:00Z', '2026-12-01T05:00:00Z'), i('2026-12-01T05:00:00Z', '2026-12-01T06:00:00Z'))).toBe(false);
    expect(intervalsOverlap(i('2026-12-01T03:00:00Z', '2026-12-01T05:00:01Z'), i('2026-12-01T05:00:00Z', '2026-12-01T06:00:00Z'))).toBe(true);
    expect(intervalsOverlap(i('2026-12-01T03:00:00Z', null), i('2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z'))).toBe(true);
    expect(intervalsOverlap(i('2026-12-01T09:00:00Z', null), i('2026-12-01T03:00:00Z', '2026-12-01T09:00:00Z'))).toBe(false);
  });

  it('validateSessionChange reports every violated rule', () => {
    const codes = (session: ReturnType<typeof i>, others: ReturnType<typeof i>[] = [], breaks: ReturnType<typeof i>[] = []) =>
      validateSessionChange({ session, otherSessions: others, breaks, now }).map((violation) => violation.code);

    expect(codes(i('2026-12-01T03:30:00Z', '2026-12-01T12:30:00Z'))).toEqual([]);
    expect(codes(i('2026-12-02T03:30:00Z', '2026-12-02T07:00:00Z'))).toEqual(['FUTURE_TIME']);
    expect(codes(i('2026-12-03T03:30:00Z', null))).toEqual(['FUTURE_TIME']);
    expect(codes(i('2026-12-01T12:30:00Z', '2026-12-01T03:30:00Z'))).toEqual(['END_NOT_AFTER_START']);
    expect(codes(i('2026-12-01T03:30:00Z', '2026-12-01T03:30:00Z'))).toEqual(['END_NOT_AFTER_START']);
    expect(codes(i('2026-11-30T03:30:00Z', '2026-12-01T03:30:01Z'))).toEqual(['TOO_LONG']);
    expect(codes(i('2026-11-30T03:30:00Z', '2026-12-01T03:30:00Z'))).toEqual([]); // exactly 24 h
    expect(codes(i('2026-12-01T03:30:00Z', '2026-12-01T12:30:00Z'), [i('2026-12-01T12:00:00Z', '2026-12-01T14:00:00Z')])).toEqual(['OVERLAP']);
    expect(codes(i('2026-12-01T03:30:00Z', '2026-12-01T12:30:00Z'), [], [i('2026-12-01T12:00:00Z', '2026-12-01T13:00:00Z')])).toEqual(['BREAK_OUTSIDE_SESSION']);
    expect(codes(i('2026-12-01T04:00:00Z', '2026-12-01T12:30:00Z'), [], [i('2026-12-01T03:45:00Z', '2026-12-01T04:15:00Z')])).toEqual(['BREAK_OUTSIDE_SESSION']);
  });

  it('validateBreakChange keeps the break inside its session and apart from its siblings', () => {
    const session = i('2026-12-01T03:30:00Z', '2026-12-01T12:30:00Z');
    const codes = (breakInterval: ReturnType<typeof i>, others: ReturnType<typeof i>[] = [], inSession = session) =>
      validateBreakChange({ breakInterval, session: inSession, otherBreaks: others, now }).map((violation) => violation.code);

    expect(codes(i('2026-12-01T07:00:00Z', '2026-12-01T07:30:00Z'))).toEqual([]);
    expect(codes(i('2026-12-01T03:00:00Z', '2026-12-01T04:00:00Z'))).toEqual(['BREAK_OUTSIDE_SESSION']);
    expect(codes(i('2026-12-01T12:00:00Z', '2026-12-01T13:00:00Z'))).toEqual(['BREAK_OUTSIDE_SESSION']);
    expect(codes(i('2026-12-01T08:00:00Z', '2026-12-01T07:00:00Z'))).toEqual(['END_NOT_AFTER_START']);
    expect(codes(i('2026-12-01T07:00:00Z', '2026-12-01T07:30:00Z'), [i('2026-12-01T07:15:00Z', '2026-12-01T07:45:00Z')])).toEqual(['OVERLAP']);
    // An open break is only possible in an open session.
    expect(codes(i('2026-12-01T07:00:00Z', null))).toEqual(['BREAK_OUTSIDE_SESSION']);
    expect(codes(i('2026-12-02T05:00:00Z', null), [], i('2026-12-02T03:30:00Z', null))).toEqual([]);
  });
});

describe('CSV rendering', () => {
  it('neutralizes formula injection', () => {
    expect(escapeCsvCell('=HYPERLINK("http://evil","x")')).toBe(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('\tcmd')).toBe("'\tcmd");
    expect(escapeCsvCell('\rcmd')).toBe(`"'\rcmd"`);
    // Harmless values are untouched; numbers stay numbers (a negative NUMBER is not a formula).
    expect(escapeCsvCell('Anita =)')).toBe('Anita =)');
    expect(escapeCsvCell(-5)).toBe('-5');
    expect(escapeCsvCell(42)).toBe('42');
  });

  it('quotes per RFC 4180 and writes a BOM with CRLF line endings', () => {
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
    expect(escapeCsvCell(true)).toBe('true');

    const csv = toCsv(['Name', 'Note'], [['O\'Brien, Pat', '=1+1'], ['Zoë', null]]);
    expect(csv).toBe('﻿Name,Note\r\n"O\'Brien, Pat",\'=1+1\r\nZoë,\r\n');
    expect(Buffer.from(csv, 'utf8').subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  it('formats durations as H:MM', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(59)).toBe('0:00');
    expect(formatDuration(30_600)).toBe('8:30');
    expect(formatDuration(100 * 3600 + 5 * 60)).toBe('100:05');
  });
});

describe('camera independence of the workforce modules', () => {
  const root = path.resolve(__dirname, '..', '..', 'src', 'modules');
  const workforce = ['attendance', 'employees', 'departments', 'shifts', 'dashboard', 'reports'];
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);
      return statSync(full).isDirectory() ? files(full) : full.endsWith('.ts') ? [full] : [];
    });

  it('nothing imports from the cameras/streaming modules, the gateway integration or its config', () => {
    const offenders: string[] = [];
    for (const module of workforce) {
      for (const file of files(path.join(root, module))) {
        const source = readFileSync(file, 'utf8');
        const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1] as string);
        if (imports.some((target) => /(^|\/)(cameras|streaming)(\/|$)/.test(target) || target.includes('integrations/'))) {
          offenders.push(`${path.relative(root, file)}: imports camera/streaming code`);
        }
        if (/STREAMING_ENABLED|MEDIAMTX_|WEBRTC_ICE|CAMERA_ALLOWED|CAMERA_HEALTH_INTERVAL/.test(source)) {
          offenders.push(`${path.relative(root, file)}: reads streaming configuration`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the attendance module does not even touch the camera tables', () => {
    for (const file of files(path.join(root, 'attendance'))) {
      expect(readFileSync(file, 'utf8'), path.basename(file)).not.toMatch(/\.(camera|cameraSecret|streamSession|cameraHealthEvent|cameraAssignment)\./);
    }
  });
});
