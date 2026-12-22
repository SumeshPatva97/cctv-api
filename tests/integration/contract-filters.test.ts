import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { runSeed } from '../../prisma/seed';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { type ApiClient, loginAs } from '../helpers/api';
import { prisma } from '../helpers/db';
import { act, at, setClock, useControlledClock } from '../helpers/factories.workforce';

/**
 * Contract conformance, part two: every list filter and sort field that docs/API-CONTRACT.md
 * §4–§7 names for an endpoint actually selects / orders what it says. Each filter is proven
 * against the unfiltered list of the same endpoint: the filtered answer must be exactly the
 * rows that satisfy the predicate, and the fixture guarantees that some rows do and some do not
 * (a filter that is silently ignored, or one that returns nothing, fails).
 *
 * Shapes, status codes and permissions are the subject of contract-conformance.test.ts.
 */

const ZONE = 'Asia/Kolkata';
const NOW = '2026-12-22 10:30'; // a Tuesday; the seeded history is 1 … 21 December
const API = '/api/v1';
const RANGE = 'from=2026-12-01&to=2026-12-22';

useControlledClock();

type Row = Record<string, unknown>;
type Envelope = { data: Row[]; meta: { page: number; pageSize: number; total: number; totalPages: number } };

/** Every row of a list endpoint, following the pagination. */
async function all(client: ApiClient, path: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const response = await client.get(`${API}${path}${separator}pageSize=100&page=${page}`);
    expect(response.status, `GET ${path} (page ${page})`).toBe(200);
    const body = response.body as Envelope;
    rows.push(...body.data);
    if (page >= body.meta.totalPages) {
      expect(rows.length, `GET ${path}: meta.total`).toBe(body.meta.total);
      return rows;
    }
  }
}

const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;
/** The path without its `from` / `to` parameters. */
function withoutRange(path: string): string {
  const [base = '', query = ''] = path.split('?');
  const kept = query.split('&').filter((part) => part !== '' && !/^(from|to)=/.test(part));
  return kept.length > 0 ? `${base}?${kept.join('&')}` : base;
}
const sorted = (values: string[]) => [...values].sort();

/**
 * `GET path?filter` returns exactly the rows of `GET path` for which `predicate` holds — and the
 * fixture has rows on both sides. A filter that names `from` / `to` replaces the range of `path`.
 */
async function expectFilter(
  client: ApiClient,
  path: string,
  filter: string,
  predicate: (row: Row) => boolean,
  key: (row: Row) => string = (row) => row.id as string,
): Promise<Row[]> {
  const label = `GET ${path} — ${filter}`;
  const universe = await all(client, path);
  const expected = universe.filter(predicate);
  const replacesRange = /(^|&)(from|to)=/.test(filter);
  const filtered = await all(client, withQuery(replacesRange ? withoutRange(path) : path, filter));
  expect(sorted(filtered.map(key)), label).toEqual(sorted(expected.map(key)));
  expect(expected.length, `${label}: the fixture has no matching row`).toBeGreaterThan(0);
  expect(expected.length, `${label}: the fixture has no excluded row`).toBeLessThan(universe.length);
  return filtered;
}

/** `sort=field:asc|desc` orders by that field (the tie-break is the endpoint's own business). */
async function expectSort(
  client: ApiClient,
  path: string,
  field: string,
  value: (row: Row) => string | number,
): Promise<void> {
  for (const direction of ['asc', 'desc'] as const) {
    const rows = await all(client, withQuery(path, `sort=${field}:${direction}`));
    const values = rows.map(value);
    const compare = (a: string | number, b: string | number) =>
      typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'en');
    const ordered = [...values].sort((a, b) => (direction === 'asc' ? compare(a, b) : compare(b, a)));
    expect(values, `GET ${path}?sort=${field}:${direction}`).toEqual(ordered);
    expect(new Set(values).size, `GET ${path}?sort=${field}: needs distinct values`).toBeGreaterThan(1);
  }
}

const contains = (value: unknown, needle: string) =>
  typeof value === 'string' && value.toLowerCase().includes(needle.toLowerCase());

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  setClock(NOW, ZONE);
  await resetRateLimiters();
  await runSeed(prisma, { NODE_ENV: 'development', SEED_ATTENDANCE_DAYS: '21' } as NodeJS.ProcessEnv);

  const user = (login: string) => prisma.user.findUniqueOrThrow({ where: { email: `${login}@demo.local` } });
  const superadmin = await loginAs(await user('superadmin'));
  const admin = await loginAs(await user('admin'));
  const auditor = await loginAs(await user('auditor'));
  const manager = await loginAs(await user('manager'));

  const [employees, sites, departments, roles] = await Promise.all([
    prisma.employee.findMany(),
    prisma.site.findMany(),
    prisma.department.findMany(),
    prisma.role.findMany(),
  ]);
  const siteId = (name: string) => sites.find((site) => site.name === name)!.id;
  const departmentId = (name: string) => departments.find((department) => department.name === name)!.id;
  const employee = (code: string) => employees.find((row) => row.employeeCode === code)!;
  const roleId = (key: string) => roles.find((role) => role.key === key)!.id;

  // Archived / disabled records for the status filters — created through the API.
  const post = async (path: string, body: object) => {
    const response = await superadmin.post(`${API}${path}`, body);
    expect(response.status, `POST ${path}`).toBe(201);
    return (response.body as { data: { id: string } }).data.id;
  };
  const oldSite = await post('/sites', { name: 'Old Depot', address: '7 Harbour Road' });
  await superadmin.patch(`${API}/sites/${oldSite}`, { status: 'ARCHIVED' }).expect(200);
  const oldDepartment = await post('/departments', { name: 'Old Projects', siteId: siteId('Warehouse') });
  await superadmin.delete(`${API}/departments/${oldDepartment}`).expect(204);
  const oldShift = await post('/shifts', {
    name: 'Old Split Shift',
    startLocalTime: '12:00',
    endLocalTime: '20:00',
    workDays: [1, 2, 3, 4, 5],
  });
  await superadmin.delete(`${API}/shifts/${oldShift}`).expect(204);
  const formerUser = await post('/users', {
    email: 'former.colleague@demo.local',
    fullName: 'Former Colleague',
    password: 'A-Long-Enough-Password-1',
    roles: [{ roleId: roleId('AUDITOR'), siteId: null }],
  });
  await superadmin.patch(`${API}/users/${formerUser}`, { status: 'DISABLED' }).expect(200);

  // A second employee with a correction request, so `employeeId` has something to exclude.
  const filed = await manager.post(`${API}/attendance/corrections`, {
    localWorkDate: '2026-12-19',
    change: {
      type: 'ADD_SESSION',
      startedAt: at('2026-12-19 10:00', ZONE).toISOString(),
      endedAt: at('2026-12-19 12:00', ZONE).toISOString(),
    },
    reason: 'Saturday stock count',
  });
  expect(filed.status).toBe(201);
  // A day that is flagged for review: a check-in whose device clock is three hours off.
  const skewed = await act(manager, 'check-in', { clientTime: at('2026-12-22 07:30', ZONE).toISOString() });
  expect(skewed.status).toBe(201);

  const siteOfEmployee = new Map(employees.map((row) => [row.id, row.siteId]));
  const departmentOfEmployee = new Map(employees.map((row) => [row.id, row.departmentId]));
  return {
    superadmin,
    admin,
    auditor,
    manager,
    siteId,
    departmentId,
    employee,
    roleId,
    siteOfEmployee,
    departmentOfEmployee,
    departmentName: (id: string) => departments.find((department) => department.id === id)!.name,
  };
}

describe('API contract conformance — list filters and sort fields', () => {
  let world: Fixture;
  const ready = async () => {
    // One seeded world for the file would be faster, but tables are truncated before each test.
    world = await fixture();
    return world;
  };

  it('§4 sites, users, roles and the audit log', { timeout: 180_000 }, async () => {
    const w = await ready();
    const root = w.superadmin;

    await expectFilter(root, '/sites', 'status=ACTIVE', (row) => row.status === 'ACTIVE');
    await expectFilter(root, '/sites', 'status=ARCHIVED', (row) => row.status === 'ARCHIVED');
    await expectFilter(root, '/sites', 'q=depot', (row) => contains(row.name, 'depot'));
    await expectFilter(root, '/sites', 'q=WAREHOUSE', (row) => contains(row.name, 'warehouse'));
    await expectSort(root, '/sites', 'name', (row) => row.name as string);

    await expectFilter(root, '/users', 'status=DISABLED', (row) => row.status === 'DISABLED');
    await expectFilter(root, '/users', 'status=ACTIVE', (row) => row.status === 'ACTIVE');
    const employeeRole = w.roleId('EMPLOYEE');
    await expectFilter(root, '/users', `roleId=${employeeRole}`, (row) =>
      (row.roles as Array<{ id: string }>).some((role) => role.id === employeeRole),
    );
    await expectFilter(
      root,
      '/users',
      'q=former',
      (row) => contains(row.email, 'former') || contains(row.fullName, 'former'),
    );
    await expectFilter(
      root,
      '/users',
      'q=MANAGER@demo',
      (row) => contains(row.email, 'manager@demo') || contains(row.fullName, 'manager@demo'),
    );
    await expectSort(root, '/users', 'email', (row) => row.email as string);

    await expectSort(root, '/roles', 'name', (row) => row.name as string);

    // Audit log: every documented filter, against what the fixture just wrote.
    const logs = await all(w.auditor, '/audit-logs');
    const actor = (row: Row) => (row.actor as { id: string } | null)?.id ?? null;
    const rootId = actor(logs.find((row) => row.action === 'site.created')!) as string;
    await expectFilter(
      w.auditor,
      '/audit-logs',
      'action=site.created',
      (row) => row.action === 'site.created',
    );
    await expectFilter(
      w.auditor,
      '/audit-logs',
      'entityType=department',
      (row) => row.entityType === 'department',
    );
    await expectFilter(w.auditor, '/audit-logs', `actorUserId=${rootId}`, (row) => actor(row) === rootId);
    const someEntity = logs.find((row) => row.entityType === 'shift')!.entityId as string;
    await expectFilter(
      w.auditor,
      '/audit-logs',
      `entityId=${someEntity}`,
      (row) => row.entityId === someEntity,
    );
    await expectFilter(
      w.auditor,
      '/audit-logs',
      'q=correction',
      (row) => contains(row.action, 'correction') || contains(row.entityType, 'correction'),
    );
    // from / to: dates in the organization timezone or instants. Audit rows are stamped by the
    // database clock, so "today" comes from the real clock here, not from the frozen one.
    const today = DateTime.now().setZone(ZONE);
    const day = (offset: number) => today.plus({ days: offset }).toISODate() as string;
    const count = async (query: string) => (await all(w.auditor, `/audit-logs?${query}`)).length;
    expect(await count(`from=${day(-1)}&to=${day(1)}`)).toBe(logs.length);
    expect(await count(`from=${day(2)}`)).toBe(0);
    expect(await count(`to=${day(-2)}`)).toBe(0);
    const instant = (minutes: number) =>
      encodeURIComponent(today.plus({ minutes }).toUTC().toISO() as string);
    expect(await count(`from=${instant(-30)}&to=${instant(30)}`)).toBe(logs.length);
    expect(await count(`from=${instant(30)}`)).toBe(0);
    expect(await count(`to=${instant(-30)}`)).toBe(0);
    await expectSort(w.auditor, '/audit-logs', 'createdAt', (row) => row.createdAt as string);
  });

  it('§5 departments, employees and shifts', { timeout: 180_000 }, async () => {
    const w = await ready();
    const { admin } = w;
    const warehouse = w.siteId('Warehouse');
    const headOffice = w.siteId('Head Office');

    await expectFilter(admin, '/departments', 'status=ARCHIVED', (row) => row.status === 'ARCHIVED');
    await expectFilter(admin, '/departments', 'status=ACTIVE', (row) => row.status === 'ACTIVE');
    await expectFilter(admin, '/departments', `siteId=${warehouse}`, (row) => row.siteId === warehouse);
    await expectFilter(admin, '/departments', 'q=secur', (row) => contains(row.name, 'secur'));
    await expectSort(admin, '/departments', 'name', (row) => row.name as string);

    await expectFilter(admin, '/employees', 'status=INACTIVE', (row) => row.status === 'INACTIVE');
    await expectFilter(admin, '/employees', 'status=ACTIVE', (row) => row.status === 'ACTIVE');
    const operations = w.departmentId('Operations');
    await expectFilter(
      admin,
      '/employees',
      `departmentId=${operations}`,
      (row) => row.departmentId === operations,
    );
    await expectFilter(admin, '/employees', `siteId=${headOffice}`, (row) => row.siteId === headOffice);
    const managerId = w.employee('EMP-0001').id;
    await expectFilter(admin, '/employees', `managerId=${managerId}`, (row) => row.managerId === managerId);
    // q: name, code or e-mail.
    const lastName = w.employee('EMP-0002').lastName;
    const searchable = (needle: string) => (row: Row) =>
      contains(row.employeeCode, needle) ||
      contains(row.firstName, needle) ||
      contains(row.lastName, needle) ||
      contains(`${String(row.firstName)} ${String(row.lastName)}`, needle) ||
      contains(row.email, needle);
    await expectFilter(admin, '/employees', 'q=emp-0002', searchable('emp-0002'));
    await expectFilter(admin, '/employees', `q=${encodeURIComponent(lastName)}`, searchable(lastName));
    const email = w.employee('EMP-0002').email;
    if (email) await expectFilter(admin, '/employees', `q=${encodeURIComponent(email)}`, searchable(email));
    // Filters combine with AND.
    await expectFilter(
      admin,
      '/employees',
      `status=ACTIVE&siteId=${warehouse}`,
      (row) => row.status === 'ACTIVE' && row.siteId === warehouse,
    );
    await expectSort(admin, '/employees', 'employeeCode', (row) => row.employeeCode as string);
    await expectSort(admin, '/employees', 'lastName', (row) => row.lastName as string);
    await expectSort(admin, '/employees', 'createdAt', (row) => row.createdAt as string);

    await expectFilter(admin, '/shifts', 'status=ARCHIVED', (row) => row.status === 'ARCHIVED');
    await expectFilter(admin, '/shifts', 'status=ACTIVE', (row) => row.status === 'ACTIVE');
    await expectFilter(admin, '/shifts', 'q=night', (row) => contains(row.name, 'night'));
    await expectSort(admin, '/shifts', 'name', (row) => row.name as string);
  });

  it('§6 attendance and correction requests', { timeout: 180_000 }, async () => {
    const w = await ready();
    const { admin } = w;
    const days = `/attendance?${RANGE}`;
    const employeeOf = (row: Row) => row.employeeId as string;

    await expectFilter(
      admin,
      days,
      'from=2026-12-10&to=2026-12-12',
      (row) => (row.localWorkDate as string) >= '2026-12-10' && (row.localWorkDate as string) <= '2026-12-12',
    );
    const demo = w.employee('EMP-0002').id;
    await expectFilter(admin, days, `employeeId=${demo}`, (row) => employeeOf(row) === demo);
    const operations = w.departmentId('Operations');
    await expectFilter(
      admin,
      days,
      `departmentId=${operations}`,
      (row) => w.departmentOfEmployee.get(employeeOf(row)) === operations,
    );
    const warehouse = w.siteId('Warehouse');
    await expectFilter(
      admin,
      days,
      `siteId=${warehouse}`,
      (row) => w.siteOfEmployee.get(employeeOf(row)) === warehouse,
    );
    await expectFilter(admin, days, 'status=IN_PROGRESS', (row) => row.status === 'IN_PROGRESS');
    await expectFilter(admin, days, 'status=COMPLETED', (row) => row.status === 'COMPLETED');
    await expectFilter(admin, days, 'isLate=true', (row) => row.isLate === true);
    await expectFilter(admin, days, 'isLate=false', (row) => row.isLate === false);
    await expectFilter(admin, days, 'flagged=true', (row) => row.flaggedForReview === true);
    await expectFilter(admin, days, 'flagged=false', (row) => row.flaggedForReview === false);
    const person = (row: Row) =>
      row.employee as { employeeCode: string; firstName: string; lastName: string };
    await expectFilter(admin, days, 'q=EMP-0007', (row) => person(row).employeeCode === 'EMP-0007');
    const lastName = w.employee('EMP-0003').lastName;
    await expectFilter(
      admin,
      days,
      `q=${encodeURIComponent(lastName)}`,
      (row) => contains(person(row).lastName, lastName) || contains(person(row).firstName, lastName),
    );
    await expectFilter(
      admin,
      days,
      `isLate=true&employeeId=${demo}`,
      (row) => row.isLate === true && employeeOf(row) === demo,
    );
    await expectSort(admin, days, 'localWorkDate', (row) => row.localWorkDate as string);
    await expectSort(admin, days, 'netWorkSeconds', (row) => row.netWorkSeconds as number);

    // Own history: from / to, and the default range of the last 30 days.
    const employeeClient = await loginAs(
      await prisma.user.findUniqueOrThrow({ where: { email: 'employee@demo.local' } }),
    );
    const own = await all(employeeClient, '/attendance/me?from=2026-12-01&to=2026-12-22');
    expect(own.every((row) => employeeOf(row) === demo)).toBe(true);
    await expectFilter(
      employeeClient,
      '/attendance/me?from=2026-12-01&to=2026-12-22',
      'from=2026-12-14&to=2026-12-18',
      (row) => (row.localWorkDate as string) >= '2026-12-14' && (row.localWorkDate as string) <= '2026-12-18',
    );
    const byDefault = await all(employeeClient, '/attendance/me');
    expect(sorted(byDefault.map((row) => row.id as string))).toEqual(
      sorted(own.map((row) => row.id as string)),
    );
    setClock('2027-01-18 10:30', ZONE); // 30 days back is 19 December
    const later = await all(employeeClient, '/attendance/me');
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((row) => (row.localWorkDate as string) >= '2026-12-19')).toBe(true);
    expect(later.length).toBeLessThan(own.length);
    setClock(NOW, ZONE);

    // Correction requests, reviewer view.
    const review = '/attendance/corrections?scope=review';
    await expectFilter(admin, review, 'status=PENDING', (row) => row.status === 'PENDING');
    await expectFilter(admin, review, 'status=APPROVED', (row) => row.status === 'APPROVED');
    await expectFilter(admin, review, `employeeId=${demo}`, (row) => employeeOf(row) === demo);
    await expectFilter(
      admin,
      review,
      'from=2026-12-17&to=2026-12-18',
      (row) => (row.localWorkDate as string) >= '2026-12-17' && (row.localWorkDate as string) <= '2026-12-18',
    );
    await expectFilter(
      admin,
      review,
      'to=2026-12-16',
      (row) => (row.localWorkDate as string) <= '2026-12-16',
    );
    // Own view (the default scope): only the caller's requests, with the same filters.
    const mine = await all(employeeClient, '/attendance/corrections');
    expect(mine.length).toBe(2);
    expect(mine.every((row) => employeeOf(row) === demo)).toBe(true);
    await expectFilter(
      employeeClient,
      '/attendance/corrections',
      'status=PENDING',
      (row) => row.status === 'PENDING',
    );
    expect(
      sorted(
        (await all(employeeClient, '/attendance/corrections?scope=mine')).map((row) => row.id as string),
      ),
    ).toEqual(sorted(mine.map((row) => row.id as string)));
  });

  it('§7 reports', { timeout: 180_000 }, async () => {
    const w = await ready();
    const { admin } = w;
    const report = `/reports/attendance?${RANGE}`;
    const rowKey = (row: Row) => `${String(row.employeeId)}|${String(row.localWorkDate)}`;
    const employeeOf = (row: Row) => row.employeeId as string;

    await expectFilter(
      admin,
      report,
      'from=2026-12-10&to=2026-12-12',
      (row) => (row.localWorkDate as string) >= '2026-12-10' && (row.localWorkDate as string) <= '2026-12-12',
      rowKey,
    );
    const demo = w.employee('EMP-0002').id;
    await expectFilter(admin, report, `employeeId=${demo}`, (row) => employeeOf(row) === demo, rowKey);
    const operations = w.departmentId('Operations');
    await expectFilter(
      admin,
      report,
      `departmentId=${operations}`,
      (row) => w.departmentOfEmployee.get(employeeOf(row)) === operations,
      rowKey,
    );
    const warehouse = w.siteId('Warehouse');
    await expectFilter(
      admin,
      report,
      `siteId=${warehouse}`,
      (row) => w.siteOfEmployee.get(employeeOf(row)) === warehouse,
      rowKey,
    );
    await expectFilter(admin, report, 'status=LATE', (row) => row.status === 'LATE', rowKey);
    await expectFilter(admin, report, 'status=ABSENT', (row) => row.status === 'ABSENT', rowKey);
    // PRESENT = attended on time, finished or still in progress.
    await expectFilter(
      admin,
      report,
      'status=PRESENT',
      (row) => row.status === 'PRESENT' || row.status === 'IN_PROGRESS',
      rowKey,
    );

    // meta.summary describes the whole filtered result, not the page.
    const summaryOf = async (query: string) => {
      const response = await admin.get(`${API}${withQuery(report, query)}`).expect(200);
      return (response.body as { meta: { total: number; summary: Record<string, number> } }).meta;
    };
    const rows = await all(admin, report);
    const expectedSummary = (subset: Row[]) => ({
      present: subset.filter((row) => row.status !== 'ABSENT').length,
      late: subset.filter((row) => row.status === 'LATE').length,
      absent: subset.filter((row) => row.status === 'ABSENT').length,
      totalNetWorkSeconds: subset.reduce((sum, row) => sum + (row.netWorkSeconds as number), 0),
    });
    expect((await summaryOf('pageSize=5')).summary).toEqual(expectedSummary(rows));
    expect((await summaryOf('pageSize=5&page=3')).summary).toEqual(expectedSummary(rows));
    const demoRows = rows.filter((row) => employeeOf(row) === demo);
    const demoMeta = await summaryOf(`employeeId=${demo}&pageSize=5`);
    expect(demoMeta.summary).toEqual(expectedSummary(demoRows));
    expect(demoMeta.total).toBe(demoRows.length);
    expect((await summaryOf('status=LATE')).summary).toEqual(
      expectedSummary(rows.filter((row) => row.status === 'LATE')),
    );

    // Working hours: the same employee-level filters; one row per employee.
    const hours = `/reports/working-hours?${RANGE}`;
    const byEmployee = (row: Row) => row.employeeId as string;
    await expectFilter(admin, hours, `employeeId=${demo}`, (row) => employeeOf(row) === demo, byEmployee);
    await expectFilter(
      admin,
      hours,
      `departmentId=${operations}`,
      (row) => w.departmentOfEmployee.get(employeeOf(row)) === operations,
      byEmployee,
    );
    await expectFilter(
      admin,
      hours,
      `siteId=${warehouse}`,
      (row) => w.siteOfEmployee.get(employeeOf(row)) === warehouse,
      byEmployee,
    );
    // The range changes the figures, not the employees.
    const wide = await all(admin, hours);
    const narrow = await all(admin, '/reports/working-hours?from=2026-12-14&to=2026-12-18');
    const worked = (list: Row[]) => list.reduce((sum, row) => sum + (row.daysWorked as number), 0);
    expect(worked(narrow)).toBeGreaterThan(0);
    expect(worked(narrow)).toBeLessThan(worked(wide));
    const attended = rows.filter((row) => row.status !== 'ABSENT').length;
    expect(worked(wide)).toBe(attended);

    // Camera health: siteId.
    const cameras = '/reports/camera-health?from=2026-12-20&to=2026-12-21';
    const siteNames = new Set((await all(admin, cameras)).map((row) => row.siteName as string));
    expect(siteNames.size).toBeGreaterThan(1);
    await expectFilter(
      admin,
      cameras,
      `siteId=${warehouse}`,
      (row) => row.siteName === 'Warehouse',
      (row) => row.cameraId as string,
    );

    // An id that matches nothing gives an empty page, not an error.
    const nobody = await admin.get(`${API}${withQuery(report, `employeeId=${randomUUID()}`)}`).expect(200);
    expect((nobody.body as Envelope).data).toEqual([]);
  });
});
