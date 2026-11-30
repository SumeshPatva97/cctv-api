import { grantsWith, type Principal } from '../common/auth/principal';

/**
 * Room naming (docs/API-CONTRACT.md §9). Rooms are assigned by the SERVER at connect time from
 * the principal's permissions and scope — clients can never subscribe themselves.
 */
export const rooms = {
  /** Every socket of one user. */
  user: (userId: string) => `user:${userId}`,
  /** Every socket of one login session (used to disconnect on revocation). */
  session: (sessionId: string) => `session:${sessionId}`,
  /** Users with organization-wide `attendance:read` (ORGANIZATION data scope, no site). */
  attendanceAll: (organizationId: string) => `org:${organizationId}:attendance:all`,
  /** Users with `attendance:read` limited to one site (ORGANIZATION data scope + site grant). */
  attendanceSite: (organizationId: string, siteId: string) =>
    `org:${organizationId}:site:${siteId}:attendance`,
  /** Users with organization-wide `cameras:read`. */
  camerasAll: (organizationId: string) => `org:${organizationId}:cameras:all`,
  /** Users with `cameras:read` limited to one site. */
  camerasSite: (organizationId: string, siteId: string) => `org:${organizationId}:site:${siteId}:cameras`,
  /** Users holding `corrections:review` (payloads are hints; REST re-checks scope). */
  correctionsReview: (organizationId: string) => `org:${organizationId}:corrections:review`,
} as const;

/**
 * Rooms a principal belongs to. TEAM/SELF-scoped `attendance:read` grants get no attendance
 * room — emitters reach those users individually with `realtime.emitToUser`.
 */
export function roomsForPrincipal(principal: Principal): string[] {
  const org = principal.organizationId;
  const result = new Set<string>([rooms.user(principal.userId), rooms.session(principal.sessionId)]);

  for (const grant of grantsWith(principal, 'attendance:read')) {
    if (grant.dataScope !== 'ORGANIZATION') continue;
    result.add(grant.siteId === null ? rooms.attendanceAll(org) : rooms.attendanceSite(org, grant.siteId));
  }
  for (const grant of grantsWith(principal, 'cameras:read')) {
    result.add(grant.siteId === null ? rooms.camerasAll(org) : rooms.camerasSite(org, grant.siteId));
  }
  if (grantsWith(principal, 'corrections:review').length > 0) {
    result.add(rooms.correctionsReview(org));
  }
  return [...result];
}
