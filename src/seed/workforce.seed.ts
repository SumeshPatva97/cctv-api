/**
 * Demo workforce data for local development and manual testing (never production — it is only
 * reached from the development branch of `runSeed`, through a lazy import).
 *
 * Master data (created once, never overwritten afterwards):
 *   4 departments, 14 employees over both sites (the three demo logins' employee records are
 *   reused), 3 shifts — "Day Shift" 09:00–18:00 (MEAL unpaid, REST paid up to 30 min),
 *   "Night Shift" 22:00–06:00 (overnight) and "Warehouse Early Shift" 07:00–16:00 — and the
 *   current shift assignments (plus one future-dated assignment).
 *
 * Attendance history (SEED_ATTENDANCE_DAYS, default 21 calendar days ending YESTERDAY in the
 * organization timezone; today is always left untouched so the demo logins can check in):
 *   every check-in, break and check-out goes through the attendance engine with a historical
 *   instant, the two correction requests and the admin adjustment through their services — the
 *   exact functions behind the HTTP API. Totals, events and audit rows are therefore real;
 *   nothing derived is written by hand here.
 *
 * Idempotency: the generated range is recorded as an audit row (`seed.attendance_generated`).
 * A later run never touches a date at or before that mark; it only appends the days that have
 * passed since (and for each employee only dates after their latest attendance day, skipping
 * anyone with an open session). The day plans are a pure function of employee code + date.
 */
import type { BreakType, Organization, PrismaClient } from '@prisma/client';
import { DateTime } from 'luxon';
import { audit } from '../common/audit/audit';
import { buildAuthContext, loadUserForAuth } from '../common/auth/authenticate';
import type { Principal } from '../common/auth/principal';
import { requestContext } from '../common/context/request-context';
import { prisma as db } from '../common/db/prisma';
import { clock } from '../common/utils/clock';
import {
  addDays,
  dbDateToIso,
  isoToDbDate,
  isoWeekday,
  localDateOf,
  zonedInstant,
  type IsoDate,
} from '../common/utils/dates';
import * as engine from '../modules/attendance/attendance.engine';
import { findOpenSession, loadEmployeeContext } from '../modules/attendance/attendance.repository';
import { createAdjustment } from '../modules/attendance/attendance.service';
import { approveCorrection, createCorrection } from '../modules/attendance/corrections.service';
import { assignmentOn, loadAssignments, type ScheduleShift } from '../modules/employees/employees.schedule';
import {
  isScheduledOn,
  scheduledMinutes,
  shiftWindow,
  type BreakPolicy,
} from '../modules/shifts/shifts.rules';

type Log = (message: string) => void;

export const DEFAULT_ATTENDANCE_HISTORY_DAYS = 21;
const MAX_ATTENDANCE_HISTORY_DAYS = 92;
export const SEED_MARKER_ACTION = 'seed.attendance_generated';
const SEED_REQUEST_ID = 'seed';
/** Employees are independent of each other, so their histories are generated side by side. */
const CONCURRENCY = 4;

// ───────────────────────── master data ─────────────────────────

type SiteName = 'Head Office' | 'Warehouse';
type ShiftKey = 'DAY' | 'NIGHT' | 'EARLY';

export const DEMO_SHIFTS: Record<
  ShiftKey,
  {
    name: string;
    startLocalTime: string;
    endLocalTime: string;
    workDays: number[];
    lateGraceMinutes: number;
    breakPolicy: BreakPolicy;
  }
> = {
  DAY: {
    name: 'Day Shift',
    startLocalTime: '09:00',
    endLocalTime: '18:00',
    workDays: [1, 2, 3, 4, 5],
    lateGraceMinutes: 10,
    // MEAL is unpaid (deducted); REST is paid for at most 30 minutes a day.
    breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 },
  },
  NIGHT: {
    name: 'Night Shift',
    startLocalTime: '22:00',
    endLocalTime: '06:00',
    workDays: [1, 2, 3, 4, 5],
    lateGraceMinutes: 15,
    breakPolicy: { paidBreakTypes: ['MEAL', 'REST'], paidBreakMinutesCap: 45 },
  },
  EARLY: {
    name: 'Warehouse Early Shift',
    startLocalTime: '07:00',
    endLocalTime: '16:00',
    workDays: [1, 2, 3, 4, 5, 6],
    lateGraceMinutes: 5,
    breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 20 },
  },
};

export const DEMO_DEPARTMENTS: ReadonlyArray<{
  name: string;
  description: string;
  site: SiteName | null;
  manager: string | null;
}> = [
  {
    name: 'Operations',
    description: 'Field operations and client sites',
    site: 'Head Office',
    manager: 'EMP-0001',
  },
  {
    name: 'Security',
    description: 'Guards and control-room operators',
    site: 'Head Office',
    manager: 'EMP-0006',
  },
  {
    name: 'Warehouse & Logistics',
    description: 'Stock, dispatch and loading',
    site: 'Warehouse',
    manager: 'EMP-0009',
  },
  { name: 'Administration', description: 'Office administration', site: null, manager: null },
];

type EmployeeSpec = {
  code: string;
  /** One of the three employee records created with the demo logins (src/seed/seed.ts). */
  demoLogin?: true;
  firstName: string;
  lastName: string;
  jobTitle: string;
  site: SiteName;
  department: string;
  manager: string | null;
  shift: ShiftKey | null;
  status: 'ACTIVE' | 'INACTIVE';
  /** A fixed past date, or a number of days before the first run (a recent hire). */
  hire: IsoDate | { daysAgo: number };
  /** Share of scheduled days the employee arrives late / does not show up. */
  lateRate: number;
  absentRate: number;
  /** Moves to another shift this many days after the first run (a future-dated assignment). */
  futureShift?: { shift: ShiftKey; inDays: number };
};

/** All synthetic — no real person. Listed so that every manager precedes their reports. */
export const DEMO_EMPLOYEES: readonly EmployeeSpec[] = [
  {
    code: 'EMP-0001',
    demoLogin: true,
    firstName: 'Demo',
    lastName: 'Manager',
    jobTitle: 'Operations Manager',
    site: 'Head Office',
    department: 'Operations',
    manager: null,
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2022-04-01',
    lateRate: 0.03,
    absentRate: 0.02,
  },
  {
    code: 'EMP-0002',
    demoLogin: true,
    firstName: 'Demo',
    lastName: 'Employee',
    jobTitle: 'Security Guard',
    site: 'Head Office',
    department: 'Security',
    manager: 'EMP-0001',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2024-06-17',
    lateRate: 0.08,
    absentRate: 0.03,
  },
  {
    code: 'EMP-0003',
    demoLogin: true,
    firstName: 'Demo',
    lastName: 'Operator',
    jobTitle: 'Security Operator',
    site: 'Head Office',
    department: 'Security',
    manager: 'EMP-0001',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2023-09-04',
    lateRate: 0.1,
    absentRate: 0.05,
  },
  {
    code: 'EMP-0004',
    firstName: 'Priya',
    lastName: 'Nair',
    jobTitle: 'Operations Coordinator',
    site: 'Head Office',
    department: 'Operations',
    manager: 'EMP-0001',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2023-02-13',
    lateRate: 0.05,
    absentRate: 0.04,
  },
  {
    code: 'EMP-0005',
    firstName: 'Rahul',
    lastName: 'Verma',
    jobTitle: 'Field Technician',
    site: 'Head Office',
    department: 'Operations',
    manager: 'EMP-0001',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2025-01-06',
    lateRate: 0.35,
    absentRate: 0.08,
    futureShift: { shift: 'NIGHT', inDays: 14 },
  },
  {
    code: 'EMP-0006',
    firstName: 'Anita',
    lastName: 'Desai',
    jobTitle: 'Security Supervisor',
    site: 'Head Office',
    department: 'Security',
    manager: 'EMP-0001',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2021-11-08',
    lateRate: 0.02,
    absentRate: 0.02,
  },
  {
    code: 'EMP-0007',
    firstName: 'Vikram',
    lastName: 'Singh',
    jobTitle: 'Security Guard',
    site: 'Head Office',
    department: 'Security',
    manager: 'EMP-0006',
    shift: 'DAY',
    status: 'ACTIVE',
    hire: '2024-03-18',
    lateRate: 0.15,
    absentRate: 0.06,
  },
  {
    code: 'EMP-0008',
    firstName: 'Imran',
    lastName: 'Khan',
    jobTitle: 'Night Guard',
    site: 'Head Office',
    department: 'Security',
    manager: 'EMP-0006',
    shift: 'NIGHT',
    status: 'ACTIVE',
    hire: '2023-07-24',
    lateRate: 0.1,
    absentRate: 0.05,
  },
  {
    code: 'EMP-0009',
    firstName: 'Sunita',
    lastName: 'Rao',
    jobTitle: 'Warehouse Supervisor',
    site: 'Warehouse',
    department: 'Warehouse & Logistics',
    manager: null,
    shift: 'EARLY',
    status: 'ACTIVE',
    hire: '2022-08-15',
    lateRate: 0.03,
    absentRate: 0.02,
  },
  {
    code: 'EMP-0010',
    firstName: 'Arjun',
    lastName: 'Mehta',
    jobTitle: 'Forklift Operator',
    site: 'Warehouse',
    department: 'Warehouse & Logistics',
    manager: 'EMP-0009',
    shift: 'EARLY',
    status: 'ACTIVE',
    hire: '2024-10-01',
    lateRate: 0.12,
    absentRate: 0.05,
  },
  {
    code: 'EMP-0011',
    firstName: 'Kavita',
    lastName: 'Joshi',
    jobTitle: 'Inventory Clerk',
    site: 'Warehouse',
    department: 'Warehouse & Logistics',
    manager: 'EMP-0009',
    shift: 'EARLY',
    status: 'ACTIVE',
    hire: '2025-05-12',
    lateRate: 0.07,
    absentRate: 0.1,
  },
  {
    code: 'EMP-0012',
    firstName: 'Deepak',
    lastName: 'Kulkarni',
    jobTitle: 'Loader (contract, flexible hours)',
    site: 'Warehouse',
    department: 'Warehouse & Logistics',
    manager: 'EMP-0009',
    shift: null,
    status: 'ACTIVE',
    hire: '2026-02-02',
    lateRate: 0,
    absentRate: 0,
  },
  {
    code: 'EMP-0013',
    firstName: 'Meera',
    lastName: 'Iyer',
    jobTitle: 'Dispatch Assistant',
    site: 'Warehouse',
    department: 'Warehouse & Logistics',
    manager: 'EMP-0009',
    shift: 'EARLY',
    status: 'ACTIVE',
    hire: { daysAgo: 10 },
    lateRate: 0.1,
    absentRate: 0.03,
  },
  {
    code: 'EMP-0014',
    firstName: 'Sanjay',
    lastName: 'Gupta',
    jobTitle: 'Office Assistant',
    site: 'Head Office',
    department: 'Administration',
    manager: null,
    shift: null,
    status: 'INACTIVE',
    hire: '2023-01-09',
    lateRate: 0,
    absentRate: 0,
  },
];

// ───────────────────────── scripted days ─────────────────────────

type DayKind = 'ON_TIME' | 'LATE' | 'SPLIT' | 'OPEN' | 'ABSENT';
type Followup = 'APPROVED_CORRECTION' | 'PENDING_CORRECTION' | 'ADMIN_ADJUSTMENT';
type Scripted = { kind: DayKind; breaks?: BreakType[]; followup?: Followup };

/**
 * Days that are guaranteed to exist after the FIRST run, keyed by employee code and by "the
 * n-th most recent scheduled day" (0 = the latest). Everything else is pseudo-random.
 */
const SCRIPTED_DAYS: Record<string, Record<number, Scripted>> = {
  // employee@demo.local — a bit of everything, and the latest day is a clean one.
  'EMP-0002': {
    0: { kind: 'ON_TIME', breaks: ['MEAL', 'REST'] },
    1: { kind: 'LATE', breaks: ['MEAL'] },
    // Forgot to check out → correction request, approved by the demo manager.
    2: { kind: 'OPEN', breaks: ['MEAL'], followup: 'APPROVED_CORRECTION' },
    // Not recorded at all → correction request that is still PENDING.
    3: { kind: 'ABSENT', followup: 'PENDING_CORRECTION' },
    4: { kind: 'ON_TIME', breaks: ['OTHER', 'MEAL', 'REST'] },
    5: { kind: 'SPLIT' },
  },
  // A check-out that is still missing (the session stays open).
  'EMP-0007': { 0: { kind: 'OPEN', breaks: ['MEAL'] } },
  // The overnight worker's latest shift is a complete one.
  'EMP-0008': { 0: { kind: 'ON_TIME', breaks: ['MEAL', 'REST'] } },
  // Check-out corrected by the demo admin (admin adjustment).
  'EMP-0010': { 2: { kind: 'ON_TIME', breaks: ['MEAL', 'REST'], followup: 'ADMIN_ADJUSTMENT' } },
};

// ───────────────────────── day plans (pure) ─────────────────────────

type PlannedAction = {
  type: 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_START' | 'BREAK_END';
  at: Date;
  breakType?: BreakType;
};

/** Deterministic pseudo-random numbers in [0, 1) for a key (FNV-1a + fmix32 → mulberry32). */
function randomFor(key: string): () => number {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Final avalanche (murmur3 fmix32): keys that differ only in their last characters — the same
  // employee on consecutive dates — must not start from correlated states.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  let state = hash >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The actions of one work day, as minutes after `base` (the shift start). Consecutive actions
 * are always several minutes apart, so the random seconds never reorder them.
 */
function buildActions(input: {
  random: () => number;
  kind: Exclude<DayKind, 'ABSENT'> | 'EXTRA' | 'FLEXIBLE';
  base: Date;
  /** Nominal length of the day in minutes. */
  length: number;
  graceMinutes: number;
  breaks?: BreakType[];
}): PlannedAction[] {
  const { random, kind, base, length, graceMinutes } = input;
  const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const at = (minute: number) => new Date(base.getTime() + minute * 60_000 + int(0, 59) * 1000);
  const wants = (type: BreakType, probability: number) =>
    input.breaks ? input.breaks.includes(type) : random() < probability;
  const onTime = () => int(-12, Math.max(0, Math.min(graceMinutes - 1, 6)));

  const actions: PlannedAction[] = [];
  const add = (type: PlannedAction['type'], minute: number, breakType?: BreakType) =>
    actions.push({ type, at: at(minute), ...(breakType ? { breakType } : {}) });
  const addBreak = (breakType: BreakType, startMinute: number, duration: number) => {
    add('BREAK_START', startMinute, breakType);
    add('BREAK_END', startMinute + duration);
  };

  switch (kind) {
    case 'ON_TIME':
    case 'LATE':
    case 'OPEN': {
      add('CHECK_IN', kind === 'LATE' ? graceMinutes + int(4, 70) : onTime());
      if (wants('OTHER', 0.12)) addBreak('OTHER', Math.round(length * 0.25) + int(-10, 10), int(5, 12));
      if (wants('MEAL', 0.92)) addBreak('MEAL', Math.round(length * 0.42) + int(-15, 15), int(28, 50));
      if (kind === 'OPEN') break; // the check-out never happens
      if (wants('REST', 0.6)) {
        // Now and then a rest break that exceeds the paid cap of the shift.
        const duration = random() < 0.18 ? int(35, 48) : int(10, 22);
        addBreak('REST', Math.round(length * 0.75) + int(-10, 20), duration);
      }
      add('CHECK_OUT', length + int(0, kind === 'LATE' ? 40 : 25));
      break;
    }
    case 'SPLIT': {
      // Two sessions with an unrecorded gap in between (e.g. an errand over lunch).
      const firstEnd = Math.round(length * 0.45) + int(-10, 10);
      add('CHECK_IN', onTime());
      add('CHECK_OUT', firstEnd);
      add('CHECK_IN', firstEnd + int(55, 90));
      if (wants('REST', 0.5)) addBreak('REST', Math.round(length * 0.8) + int(0, 10), int(10, 18));
      add('CHECK_OUT', length + int(0, 20));
      break;
    }
    case 'EXTRA': {
      // A short session on a day off.
      const start = int(0, 60);
      add('CHECK_IN', start);
      add('CHECK_OUT', start + int(150, 240));
      break;
    }
    case 'FLEXIBLE': {
      add('CHECK_IN', int(-20, 40));
      if (wants('MEAL', 0.7)) addBreak('MEAL', Math.round(length * 0.45) + int(-10, 10), int(20, 35));
      add('CHECK_OUT', length + int(-30, 30));
      break;
    }
  }
  return actions;
}

/** What an employee does on a calendar date — a pure function of employee code, date and shift. */
function planDay(input: {
  spec: Pick<EmployeeSpec, 'code' | 'lateRate' | 'absentRate'>;
  date: IsoDate;
  shift: ScheduleShift | null;
  zone: string;
  scripted?: Scripted;
}): PlannedAction[] {
  const { spec, date, shift, zone, scripted } = input;
  const random = randomFor(`${spec.code}|${date}`);

  if (!shift) {
    // No shift: flexible hours on some weekdays, nothing to be late for.
    if (isoWeekday(date) > 5 || random() >= 0.55) return [];
    return buildActions({
      random,
      kind: 'FLEXIBLE',
      base: zonedInstant(date, '10:00', zone),
      length: 360,
      graceMinutes: 0,
    });
  }

  const common = {
    random,
    base: shiftWindow(shift, date, zone).start,
    length: scheduledMinutes(shift),
    graceMinutes: shift.lateGraceMinutes,
  };
  if (!isScheduledOn(shift, date)) {
    return random() < 0.04 ? buildActions({ ...common, kind: 'EXTRA' }) : [];
  }

  let kind: DayKind;
  if (scripted) {
    kind = scripted.kind;
  } else {
    const roll = random();
    if (roll < spec.absentRate) kind = 'ABSENT';
    else if (roll < spec.absentRate + spec.lateRate) kind = 'LATE';
    else if (roll < spec.absentRate + spec.lateRate + 0.07) kind = 'SPLIT';
    else kind = 'ON_TIME';
  }
  if (kind === 'ABSENT') return [];
  return buildActions({ ...common, kind, breaks: scripted?.breaks });
}

// ───────────────────────── helpers ─────────────────────────

/** `SEED_ATTENDANCE_DAYS`: calendar days of history to generate (0 = master data only). */
export function attendanceHistoryDays(env: NodeJS.ProcessEnv): number {
  const raw = env.SEED_ATTENDANCE_DAYS?.trim();
  if (!raw) return DEFAULT_ATTENDANCE_HISTORY_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 0 || days > MAX_ATTENDANCE_HISTORY_DAYS) {
    throw new Error(`SEED_ATTENDANCE_DAYS must be an integer from 0 to ${MAX_ATTENDANCE_HISTORY_DAYS}`);
  }
  return days;
}

/**
 * The attendance engine and services write through the application's own database client.
 * Make sure the client the seed was started with talks to the same database.
 */
async function assertSameDatabase(client: PrismaClient): Promise<void> {
  const identify = async (target: PrismaClient) => {
    const [row] = await target.$queryRaw<Array<{ name: string; port: number | null }>>`
      SELECT current_database()::text AS name, inet_server_port() AS port`;
    return `${row?.name ?? '?'}:${row?.port ?? 'socket'}`;
  };
  const [given, own] = await Promise.all([identify(client), identify(db)]);
  if (given !== own) {
    throw new Error(
      `The workforce seed writes through the application database (${own}) but was started for ${given}; ` +
        'set DATABASE_URL so that both are the same database',
    );
  }
}

async function principalOf(email: string): Promise<Principal> {
  const user = await db.user.findUnique({ where: { email }, select: { id: true } });
  const loaded = user ? await loadUserForAuth(db, user.id) : null;
  if (!loaded) throw new Error(`Demo login ${email} is missing; run the base seed first`);
  return buildAuthContext(loaded, '00000000-0000-4000-8000-000000000000').principal;
}

/** Runs a service call the way a request of `principal` would (the audit trail needs an actor). */
function actingAs<T>(principal: Principal, work: () => Promise<T>): Promise<T> {
  return requestContext.run(
    { requestId: SEED_REQUEST_ID, ipAddress: null, userAgent: null, principal },
    work,
  );
}

async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  });
  await Promise.all(workers);
}

// ───────────────────────── master data writers ─────────────────────────

type SeededEmployee = { id: string; userId: string | null; spec: EmployeeSpec };

async function ensureMasterData(
  organization: Organization,
  today: IsoDate,
  log: Log,
): Promise<SeededEmployee[]> {
  const organizationId = organization.id;
  const sites = await db.site.findMany({ where: { organizationId }, select: { id: true, name: true } });
  const siteId = (name: SiteName | null): string | null => {
    if (name === null) return null;
    const site = sites.find((candidate) => candidate.name === name);
    if (!site) throw new Error(`Site "${name}" is missing; run the base seed first`);
    return site.id;
  };

  // Departments first (employees point at them); their managers are set once those exist.
  const departmentIdByName = new Map<string, string>();
  const newDepartments: Array<{ id: string; manager: string }> = [];
  for (const spec of DEMO_DEPARTMENTS) {
    const key = { organizationId_name: { organizationId, name: spec.name } };
    let department = await db.department.findUnique({ where: key, select: { id: true } });
    if (!department) {
      department = await db.department.create({
        data: { organizationId, name: spec.name, description: spec.description, siteId: siteId(spec.site) },
        select: { id: true },
      });
      if (spec.manager) newDepartments.push({ id: department.id, manager: spec.manager });
    }
    departmentIdByName.set(spec.name, department.id);
  }

  const employees: SeededEmployee[] = [];
  const employeeIdByCode = new Map<string, string>();
  let created = 0;
  for (const spec of DEMO_EMPLOYEES) {
    const key = { organizationId_employeeCode: { organizationId, employeeCode: spec.code } };
    const hireDate = isoToDbDate(
      typeof spec.hire === 'string' ? spec.hire : addDays(today, -spec.hire.daysAgo),
    );
    const departmentId = departmentIdByName.get(spec.department) ?? null;
    let employee = await db.employee.findUnique({
      where: key,
      select: { id: true, userId: true, departmentId: true, hireDate: true },
    });
    if (employee) {
      // The base seed creates the demo logins' records without these; fill the blanks only.
      const blanks = {
        ...(spec.demoLogin && employee.departmentId === null ? { departmentId } : {}),
        ...(spec.demoLogin && employee.hireDate === null ? { hireDate } : {}),
      };
      if (Object.keys(blanks).length > 0)
        await db.employee.update({ where: { id: employee.id }, data: blanks });
    } else {
      if (spec.demoLogin) throw new Error(`Employee ${spec.code} is missing; run the base seed first`);
      const number = spec.code.slice(-2);
      employee = await db.employee.create({
        data: {
          organizationId,
          employeeCode: spec.code,
          firstName: spec.firstName,
          lastName: spec.lastName,
          email: `${spec.firstName}.${spec.lastName}@demo.local`.toLowerCase(),
          phone: `+91 22 5550 01${number}`,
          jobTitle: spec.jobTitle,
          status: spec.status,
          hireDate,
          siteId: siteId(spec.site),
          departmentId,
          managerId: spec.manager ? (employeeIdByCode.get(spec.manager) ?? null) : null,
        },
        select: { id: true, userId: true, departmentId: true, hireDate: true },
      });
      created += 1;
    }
    employeeIdByCode.set(spec.code, employee.id);
    employees.push({ id: employee.id, userId: employee.userId, spec });
  }
  for (const department of newDepartments) {
    await db.department.update({
      where: { id: department.id },
      data: { managerEmployeeId: employeeIdByCode.get(department.manager) ?? null },
    });
  }

  const shiftIdByKey = new Map<ShiftKey, string>();
  for (const [key, spec] of Object.entries(DEMO_SHIFTS) as Array<
    [ShiftKey, (typeof DEMO_SHIFTS)[ShiftKey]]
  >) {
    const where = { organizationId_name: { organizationId, name: spec.name } };
    const shift =
      (await db.shift.findUnique({ where, select: { id: true } })) ??
      (await db.shift.create({ data: { organizationId, ...spec }, select: { id: true } }));
    shiftIdByKey.set(key, shift.id);
  }

  // Assignments only for employees who have none at all — never on top of someone's changes.
  let assigned = 0;
  for (const { id: employeeId, spec } of employees) {
    if (!spec.shift) continue;
    if ((await db.employeeShiftAssignment.count({ where: { employeeId } })) > 0) continue;
    const employee = await db.employee.findUniqueOrThrow({
      where: { id: employeeId },
      select: { hireDate: true },
    });
    const effectiveFrom = employee.hireDate ?? isoToDbDate('2022-01-01');
    const change = spec.futureShift ? addDays(today, spec.futureShift.inDays) : null;
    await db.employeeShiftAssignment.create({
      data: {
        organizationId,
        employeeId,
        shiftId: shiftIdByKey.get(spec.shift) as string,
        effectiveFrom,
        effectiveTo: change ? isoToDbDate(addDays(change, -1)) : null,
      },
    });
    if (spec.futureShift && change) {
      await db.employeeShiftAssignment.create({
        data: {
          organizationId,
          employeeId,
          shiftId: shiftIdByKey.get(spec.futureShift.shift) as string,
          effectiveFrom: isoToDbDate(change),
        },
      });
    }
    assigned += 1;
  }

  log(
    `workforce: ${DEMO_DEPARTMENTS.length} departments, ${employees.length} employees (${created} new), ` +
      `${shiftIdByKey.size} shifts, ${assigned} employees newly assigned to a shift`,
  );
  return employees;
}

// ───────────────────────── attendance history ─────────────────────────

type GenerationContext = {
  organization: Organization;
  now: Date;
  /** Inclusive calendar range to generate. */
  from: IsoDate;
  to: IsoDate;
  /** First generation for this organization: the scripted days and follow-ups apply. */
  initial: boolean;
};

const localClock = (instant: Date, zone: string) => DateTime.fromJSDate(instant, { zone }).toFormat('HH:mm');

async function runFollowup(
  followup: Followup,
  employee: SeededEmployee,
  date: IsoDate,
  shift: ScheduleShift,
  zone: string,
): Promise<void> {
  const window = shiftWindow(shift, date, zone);
  switch (followup) {
    case 'APPROVED_CORRECTION': {
      const open = await findOpenSession(db, employee.id);
      if (
        !open ||
        (await db.correctionRequest.count({ where: { employeeId: employee.id, status: 'APPROVED' } })) > 0
      )
        return;
      const endedAt = new Date(window.end.getTime() + 6 * 60_000);
      const requester = await principalOf('employee@demo.local');
      const request = await actingAs(requester, () =>
        createCorrection(requester, {
          localWorkDate: date,
          change: { type: 'EDIT_SESSION', workSessionId: open.id, endedAt: endedAt.toISOString() },
          reason: `I forgot to check out at the end of my shift; I left at about ${localClock(endedAt, zone)}.`,
        }),
      );
      const reviewer = await principalOf('manager@demo.local');
      await actingAs(reviewer, () =>
        approveCorrection(reviewer, request.id, 'Confirmed against the site register.'),
      );
      return;
    }
    case 'PENDING_CORRECTION': {
      if ((await db.correctionRequest.count({ where: { employeeId: employee.id, status: 'PENDING' } })) > 0)
        return;
      const requester = await principalOf('employee@demo.local');
      await actingAs(requester, () =>
        createCorrection(requester, {
          localWorkDate: date,
          change: {
            type: 'ADD_SESSION',
            startedAt: new Date(window.start.getTime() + 3 * 60_000).toISOString(),
            endedAt: new Date(window.end.getTime() + 2 * 60_000).toISOString(),
          },
          reason: 'I was on duty at the client site all day and could not check in from there.',
        }),
      );
      return;
    }
    case 'ADMIN_ADJUSTMENT': {
      const adjusted = await db.attendanceEvent.count({
        where: { employeeId: employee.id, eventType: 'ADMIN_ADJUSTMENT' },
      });
      const session = await db.workSession.findFirst({
        where: {
          employeeId: employee.id,
          voidedAt: null,
          endedAt: { not: null },
          attendanceDay: { localWorkDate: isoToDbDate(date) },
        },
        orderBy: { startedAt: 'desc' },
      });
      if (adjusted > 0 || !session?.endedAt) return;
      const admin = await principalOf('admin@demo.local');
      const endedAt = new Date(session.endedAt.getTime() + 50 * 60_000);
      await actingAs(admin, () =>
        createAdjustment(admin, {
          employeeId: employee.id,
          change: { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: endedAt.toISOString() },
          reason: 'Stayed for the monthly stock count; check-out corrected per the supervisor report.',
        }),
      );
      return;
    }
  }
}

/** One employee's history, oldest day first, through the attendance engine. */
async function generateForEmployee(employee: SeededEmployee, context: GenerationContext): Promise<number> {
  const { organization, now } = context;
  const record = await loadEmployeeContext(db, organization.id, employee.id);
  if (!record || record.status !== 'ACTIVE') return 0;
  // Never on top of existing attendance: only after the employee's latest day, and not at all
  // while a session is open (it would have to be closed first).
  if (await findOpenSession(db, employee.id)) return 0;
  const [latest, hired] = await Promise.all([
    db.attendanceDay.findFirst({
      where: { employeeId: employee.id },
      orderBy: { localWorkDate: 'desc' },
      select: { localWorkDate: true },
    }),
    db.employee.findUniqueOrThrow({ where: { id: employee.id }, select: { hireDate: true } }),
  ]);
  let from = context.from;
  if (latest && dbDateToIso(latest.localWorkDate) >= from)
    from = addDays(dbDateToIso(latest.localWorkDate), 1);
  if (hired.hireDate && dbDateToIso(hired.hireDate) > from) from = dbDateToIso(hired.hireDate);
  if (from > context.to) return 0;

  const dates: IsoDate[] = [];
  for (let date = from; date <= context.to; date = addDays(date, 1)) dates.push(date);
  const assignments = (await loadAssignments(db, [employee.id], from, context.to)).get(employee.id);
  const shiftOn = (date: IsoDate) => assignmentOn(assignments, date)?.shift ?? null;

  // "n-th most recent scheduled day" → scripted day.
  const scriptedByDate = new Map<IsoDate, Scripted>();
  if (context.initial) {
    const scheduled = dates
      .filter((date) => {
        const shift = shiftOn(date);
        return shift !== null && isScheduledOn(shift, date);
      })
      .reverse();
    for (const [index, scripted] of Object.entries(SCRIPTED_DAYS[employee.spec.code] ?? {})) {
      const date = scheduled[Number(index)];
      if (date) scriptedByDate.set(date, scripted);
    }
  }

  const actor = { organizationId: organization.id, employeeId: employee.id, actorUserId: employee.userId };
  const deferred: Array<() => Promise<void>> = [];
  let recorded = 0;
  let reachedNow = false;
  for (const date of dates) {
    const shift = shiftOn(date);
    const scripted = scriptedByDate.get(date);
    const actions = planDay({ spec: employee.spec, date, shift, zone: record.zone, scripted });
    let performed = 0;
    for (const action of actions) {
      // Nothing may lie in the future (an overnight shift can still be running right now).
      reachedNow = action.at.getTime() > now.getTime();
      if (reachedNow) break;
      const input = { ...actor, at: action.at };
      if (action.type === 'CHECK_IN') await engine.checkIn(input);
      else if (action.type === 'CHECK_OUT') await engine.checkOut(input);
      else if (action.type === 'BREAK_START')
        await engine.startBreak({ ...input, breakType: action.breakType });
      else await engine.endBreak(input);
      performed += 1;
    }
    if (performed > 0) recorded += 1;
    if (reachedNow) break;

    if (scripted?.followup && shift) {
      const followup = () => runFollowup(scripted.followup as Followup, employee, date, shift, record.zone);
      // The missing check-out must be repaired before the next check-in; the rest can wait.
      if (scripted.followup === 'APPROVED_CORRECTION') await followup();
      else deferred.push(followup);
    }
  }
  for (const followup of deferred) await followup();
  return recorded;
}

export type WorkforceSeedResult = {
  employees: number;
  /** The calendar range generated by THIS run (null when there was nothing to do). */
  generated: { from: IsoDate; to: IsoDate; attendanceDays: number } | null;
};

export async function seedWorkforce(
  client: PrismaClient,
  organization: Organization,
  log: Log = () => undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkforceSeedResult> {
  const historyDays = attendanceHistoryDays(env);
  await assertSameDatabase(client);

  const now = clock.now();
  const today = localDateOf(now, organization.timezone);
  const yesterday = addDays(today, -1);
  const employees = await ensureMasterData(organization, today, log);
  if (historyDays === 0) return { employees: employees.length, generated: null };

  const marker = await db.auditLog.findFirst({
    where: { organizationId: organization.id, action: SEED_MARKER_ACTION },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  const seededTo = (marker?.metadata as { to?: unknown } | null)?.to;
  const earliest = addDays(yesterday, -(historyDays - 1));
  const from =
    typeof seededTo === 'string' && addDays(seededTo, 1) > earliest ? addDays(seededTo, 1) : earliest;
  if (from > yesterday) {
    log(`attendance: history already generated up to ${String(seededTo)}; nothing to add`);
    return { employees: employees.length, generated: null };
  }

  const context: GenerationContext = { organization, now, from, to: yesterday, initial: marker === null };
  let attendanceDays = 0;
  await inParallel(employees, CONCURRENCY, async (employee) => {
    // (not `+=` across the await: the workers run concurrently)
    const recorded = await generateForEmployee(employee, context);
    attendanceDays += recorded;
  });

  await audit.record(
    { organizationId: organization.id, actorUserId: null, requestId: SEED_REQUEST_ID, ipAddress: null },
    {
      action: SEED_MARKER_ACTION,
      entityType: 'organization',
      entityId: organization.id,
      metadata: { from, to: yesterday, employees: employees.length, attendanceDays },
    },
  );
  log(
    `attendance: ${attendanceDays} employee-days generated for ${from} … ${yesterday} (today is left open)`,
  );
  return { employees: employees.length, generated: { from, to: yesterday, attendanceDays } };
}
