import { prisma } from '../../common/db/prisma';
import { logger } from '../../common/logger';
import { dbDateToIso } from '../../common/utils/dates';
import { realtime, rooms } from '../../realtime';
import { currentState } from './attendance.service';

/**
 * Realtime hints after an attendance write has COMMITTED (docs/API-CONTRACT.md §9). Payloads
 * carry ids and a state only; clients refetch through REST, where scope is enforced again.
 *
 * Fire-and-forget: a failure here is logged and can never fail or delay the request.
 */

/**
 * Users who see the employee through a TEAM-scoped `permission` grant: their manager and the
 * manager of their department — if that grant is not limited to another site.
 */
async function teamReaderUserIds(employeeId: string, permission: string): Promise<string[]> {
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: {
      siteId: true,
      manager: { select: { userId: true, status: true } },
      department: { select: { manager: { select: { userId: true, status: true } } } },
    },
  });
  // A terminated manager has no team any more (see employeeScopeWhere).
  const candidates = [employee?.manager, employee?.department?.manager]
    .filter((manager) => manager?.status !== 'TERMINATED')
    .map((manager) => manager?.userId)
    .filter((id): id is string => typeof id === 'string');
  if (candidates.length === 0) return [];
  const readers = await prisma.user.findMany({
    where: {
      id: { in: candidates },
      status: 'ACTIVE',
      userRoles: {
        some: {
          OR: [{ siteId: null }, ...(employee?.siteId ? [{ siteId: employee.siteId }] : [])],
          role: { dataScope: 'TEAM', rolePermissions: { some: { permission: { key: permission } } } },
        },
      },
    },
    select: { id: true },
  });
  return readers.map((user) => user.id);
}

async function emitAttendanceUpdated(attendanceDayIds: readonly string[]): Promise<void> {
  const days = await prisma.attendanceDay.findMany({
    where: { id: { in: [...attendanceDayIds] } },
    select: {
      id: true,
      organizationId: true,
      employeeId: true,
      localWorkDate: true,
      employee: { select: { userId: true, siteId: true } },
    },
  });
  for (const day of days) {
    const payload = {
      attendanceDayId: day.id,
      employeeId: day.employeeId,
      localWorkDate: dbDateToIso(day.localWorkDate),
      state: await currentState(day.employeeId),
    };
    const targetRooms = [rooms.attendanceAll(day.organizationId)];
    if (day.employee.siteId) targetRooms.push(rooms.attendanceSite(day.organizationId, day.employee.siteId));
    realtime.emitToRoom(targetRooms, 'attendance.updated', payload);

    const users = new Set(await teamReaderUserIds(day.employeeId, 'attendance:read'));
    if (day.employee.userId) users.add(day.employee.userId);
    for (const userId of users) realtime.emitToUser(userId, 'attendance.updated', payload);
  }
}

async function emitCorrectionUpdated(correctionRequestId: string): Promise<void> {
  const request = await prisma.correctionRequest.findUnique({
    where: { id: correctionRequestId },
    select: {
      id: true,
      organizationId: true,
      employeeId: true,
      status: true,
      requestedById: true,
      employee: { select: { siteId: true } },
    },
  });
  if (!request) return;
  const payload = { correctionRequestId: request.id, employeeId: request.employeeId, status: request.status };
  // Reviewers are told only about requests they could open: organization-wide reviewers through
  // their room, site reviewers through the room of the employee's site, TEAM reviewers one by one.
  const targetRooms = [rooms.correctionsReview(request.organizationId)];
  if (request.employee.siteId) {
    targetRooms.push(rooms.correctionsReviewSite(request.organizationId, request.employee.siteId));
  }
  realtime.emitToRoom(targetRooms, 'correction.updated', payload);

  const users = new Set(await teamReaderUserIds(request.employeeId, 'corrections:review'));
  users.add(request.requestedById);
  for (const userId of users) realtime.emitToUser(userId, 'correction.updated', payload);
}

const swallow = (what: string) => (error: unknown) =>
  logger.warn({ err: error }, `realtime ${what} hint failed`);

export function notifyAttendanceUpdated(attendanceDayIds: readonly string[]): void {
  if (attendanceDayIds.length === 0) return;
  emitAttendanceUpdated(attendanceDayIds).catch(swallow('attendance.updated'));
}

export function notifyCorrectionUpdated(correctionRequestId: string): void {
  emitCorrectionUpdated(correctionRequestId).catch(swallow('correction.updated'));
}
