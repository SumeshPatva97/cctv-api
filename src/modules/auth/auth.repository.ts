import { prisma } from '../../common/db/prisma';

const accountSelect = {
  id: true,
  organizationId: true,
  email: true,
  passwordHash: true,
  status: true,
  mfaEnabled: true,
  mfaSecretEncrypted: true,
  failedLoginCount: true,
  lockedUntil: true,
  organization: { select: { status: true } },
} as const;

/** E-mail addresses are globally unique and stored lower-cased, so login needs no tenant hint. */
export function findUserByEmail(email: string) {
  return prisma.user.findUnique({ where: { email: email.toLowerCase() }, select: accountSelect });
}

export function findUserById(id: string) {
  return prisma.user.findUnique({ where: { id }, select: accountSelect });
}

/** Atomically counts one more failed attempt and returns the new total. */
export async function incrementFailedLogins(userId: string): Promise<number> {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { failedLoginCount: { increment: 1 } },
    select: { failedLoginCount: true },
  });
  return updated.failedLoginCount;
}

/** Locks the account and restarts the failure count for the time after the lock. */
export async function lockUser(userId: string, lockedUntil: Date): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { lockedUntil, failedLoginCount: 0 } });
}
