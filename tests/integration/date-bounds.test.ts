import { describe, expect, it } from 'vitest';
import { loginAs, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';
import { createWorker, setClock, useControlledClock } from '../helpers/factories.workforce';

/**
 * A date far outside any real attendance or HR record is a validation error on every endpoint
 * that takes one — never a server error (year 0 cannot be shifted by a time-zone offset).
 */
useControlledClock();

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;

describe('dates outside the supported years', () => {
  it('are refused with 400 VALIDATION_ERROR by every query that takes a date', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const admin = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const worker = await loginAs((await createWorker(org)).user);
    setClock('2026-12-02 12:00');

    const adminPaths = [
      '/api/v1/reports/attendance?from=0000-01-01&to=0000-01-02',
      '/api/v1/reports/attendance?from=0001-01-01&to=0001-01-02',
      '/api/v1/reports/working-hours?from=0000-01-01&to=0000-01-02',
      '/api/v1/reports/camera-health?from=0000-01-01&to=0000-01-02',
      '/api/v1/reports/attendance?from=3000-01-01&to=3000-01-02',
      '/api/v1/dashboard/summary?date=0000-01-01',
      '/api/v1/dashboard/summary?date=0001-01-01',
      '/api/v1/dashboard/summary?date=9999-12-31',
      '/api/v1/attendance?from=0000-01-01&to=0000-01-02',
      '/api/v1/attendance?from=0000-01-01T00:00:00Z',
      '/api/v1/attendance/corrections?from=0000-01-01',
      '/api/v1/audit-logs?from=0000-01-01',
      '/api/v1/audit-logs?to=0001-01-01T00:00:00Z',
    ];
    for (const path of adminPaths) {
      const response = await admin.get(path);
      expect(response.status, path).toBe(400);
      expect(errorOf(response).code, path).toBe('VALIDATION_ERROR');
    }
    for (const path of [
      '/api/v1/attendance/me?from=0000-01-01&to=0000-01-31',
      '/api/v1/attendance/me/summary?from=0001-01-01&to=0001-01-31',
    ]) {
      const response = await worker.get(path);
      expect(response.status, path).toBe(400);
    }
  });

  it('are refused with 400 by every body that takes a date or a timestamp', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const admin = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const worker = await createWorker(org);
    const workerClient = await loginAs(worker.user);
    setClock('2026-12-02 12:00');

    const correction = await workerClient.post('/api/v1/attendance/corrections', {
      localWorkDate: '0000-01-01',
      change: { type: 'ADD_SESSION', startedAt: '0000-01-01T03:00:00Z', endedAt: '0000-01-01T09:00:00Z' },
      reason: 'Out of range date',
    });
    expect(correction.status).toBe(400);
    expect(
      errorOf(correction)
        .details.map((detail) => detail.path)
        .sort(),
    ).toEqual(['change.endedAt', 'change.startedAt', 'localWorkDate']);

    const adjustment = await admin.post('/api/v1/attendance/adjustments', {
      employeeId: worker.employee.id,
      change: { type: 'ADD_SESSION', startedAt: '0001-01-01T03:00:00Z', endedAt: '0001-01-01T09:00:00Z' },
      reason: 'Out of range date',
    });
    expect(adjustment.status).toBe(400);

    const exportJob = await admin.post('/api/v1/reports/exports', {
      report: 'attendance',
      filters: { from: '0000-01-01', to: '0000-01-02' },
    });
    expect(exportJob.status).toBe(400);

    const hire = await admin.patch(`/api/v1/employees/${worker.employee.id}`, { hireDate: '0001-01-01' });
    expect(hire.status).toBe(400);
    const assignment = await admin.post(`/api/v1/employees/${worker.employee.id}/shift-assignments`, {
      shiftId: '6f1f4d1f-2a10-4a55-9d5e-0b0f7a526d0e',
      effectiveFrom: '0000-01-01',
    });
    expect(assignment.status).toBe(400);

    expect(await prisma.correctionRequest.count()).toBe(0);
    expect(await prisma.attendanceEvent.count()).toBe(0);
  });

  it('the first and the last supported year work', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const admin = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    await createWorker(org);
    setClock('2026-12-02 12:00');

    for (const path of [
      '/api/v1/reports/attendance?from=1900-01-01&to=1900-01-31',
      '/api/v1/reports/working-hours?from=2999-12-01&to=2999-12-31',
      '/api/v1/reports/camera-health?from=1900-01-01&to=1900-01-31',
      '/api/v1/dashboard/summary?date=1900-01-01',
      '/api/v1/dashboard/summary?date=2999-12-31',
      '/api/v1/attendance?from=1900-01-01&to=2999-12-31',
      '/api/v1/audit-logs?from=1900-01-01&to=2999-12-31',
    ]) {
      const response = await admin.get(path);
      expect(response.status, path).toBe(200);
    }
  });
});
