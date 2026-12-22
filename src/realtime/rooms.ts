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
  /** Users with organization-wide `corrections:review` (ORGANIZATION data scope, no site). */
  correctionsReview: (organizationId: string) => `org:${organizationId}:corrections:review`,
  /** Users with `corrections:review` limited to one site (ORGANIZATION data scope + site grant). */
  correctionsReviewSite: (organizationId: string, siteId: string) =>
    `org:${organizationId}:site:${siteId}:corrections:review`,
} as const;

/**
 * Rooms a principal belongs to. A room only ever carries what every member may see through
 * REST: TEAM/SELF-scoped `attendance:read` and `corrections:review` grants get no room —
 * emitters reach those users individually with `realtime.emitToUser`.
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
  for (const grant of grantsWith(principal, 'corrections:review')) {
    if (grant.dataScope !== 'ORGANIZATION') continue;
    result.add(
      grant.siteId === null ? rooms.correctionsReview(org) : rooms.correctionsReviewSite(org, grant.siteId),
    );
  }
  return [...result];
}
