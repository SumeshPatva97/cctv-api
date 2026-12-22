import { authenticator } from 'otplib';
import { audit } from '../../common/audit/audit';
import { userAccessEvents } from '../../common/auth/access-events';
import { authenticateSession, type AuthContext } from '../../common/auth/authenticate';
import * as ephemeral from '../../common/auth/ephemeral';
import { hashPassword, verifyDummyPassword, verifyPassword } from '../../common/auth/password';
import {
  createSession,
  nextSessionExpiry,
  revokeSession,
  revokeUserSessions,
  type SessionMeta,
} from '../../common/auth/sessions';
import {
  MFA_TOKEN_TTL_SECONDS,
  generateRefreshToken,
  hashRefreshToken,
  refreshTokenSession,
  signAccessToken,
  signMfaToken,
  verifyMfaToken,
} from '../../common/auth/tokens';
import { sha256Hex } from '../../common/crypto/hash';
import { secretBox } from '../../common/crypto/secret-box';
import { prisma } from '../../common/db/prisma';
import {
  AccountLockedError,
  ConflictError,
  ForbiddenError,
  InvalidCredentialsError,
  SessionRevokedError,
  UnauthenticatedError,
  ValidationError,
} from '../../common/errors';
import { logger } from '../../common/logger';
import { realtime } from '../../realtime';
import * as repository from './auth.repository';
import type { ChangePasswordBody, LoginBody, Me, MfaDisableBody, MfaVerifyBody } from './auth.schema';
import type { IssuedSession, LoginResult, RefreshResult } from './auth.types';

/** Login lockout policy (docs/API-CONTRACT.md §2): 5 consecutive failures → 15 minutes. */
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_SECONDS = 15 * 60;
/**
 * Window in which the previous refresh token is still tolerated after a rotation (two tabs
 * refreshing at once, a retried request). Outside it, presenting a rotated token is treated
 * as theft and revokes the session.
 */
export const REFRESH_REUSE_GRACE_SECONDS = 10;

const MFA_ISSUER = 'CCTV CRM';
const totp = authenticator.clone({ window: 1 });

const mfaAad = (userId: string) => `user-mfa:${userId}`;

const TOTP_STEP_SECONDS = 30;
/** A code stays valid for the previous, the current and the next step (`window: 1`). */
const TOTP_REPLAY_TTL_SECONDS = 4 * TOTP_STEP_SECONDS;

/**
 * Checks a sign-in TOTP code and burns it: the time step a code belongs to is accepted once per
 * user, so a code that was observed (shoulder surfing, a phishing proxy) cannot be replayed
 * while it is still inside its validity window.
 */
async function consumeLoginCode(userId: string, secret: string, code: string): Promise<boolean> {
  const delta = totp.checkDelta(code, secret);
  if (delta === null) return false;
  const step = Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS) + delta;
  return ephemeral.consumeOnce(`totp:${userId}:${step}`, TOTP_REPLAY_TTL_SECONDS);
}

/**
 * Sign-in attempts on one account are evaluated one at a time (per process): each attempt sees
 * the failure count and the lock left by the one before it, so a burst of parallel guesses
 * cannot all be checked before the fifth failure locks the account. With several API instances
 * the overshoot is bounded by the number of instances.
 */
const oneAttemptAtATime = <T>(userId: string, attempt: () => Promise<T>): Promise<T> =>
  ephemeral.serialized(`login:${userId}`, attempt);

/**
 * An address without an account answers exactly like one with an account: 401 for the first
 * failures, then 423 for the lockout period. Otherwise the 423 would tell an attacker which
 * addresses are registered.
 */
async function failUnknownAddress(email: string, password: string): Promise<never> {
  const key = `login-unknown:${sha256Hex(email.toLowerCase())}`;
  const locked = await ephemeral.secondsLeft(`${key}:locked`);
  if (locked > 0) throw new AccountLockedError(locked);

  // Spend the same time as a real check.
  await verifyDummyPassword(password);
  logger.info({ reason: 'unknown_email' }, 'login failed');
  const failures = await ephemeral.increment(key, LOCKOUT_SECONDS);
  if (failures >= MAX_FAILED_LOGINS) {
    await ephemeral.mark(`${key}:locked`, LOCKOUT_SECONDS);
    await ephemeral.forget(key);
    throw new AccountLockedError(LOCKOUT_SECONDS);
  }
  throw new InvalidCredentialsError();
}

export function toMe(auth: AuthContext): Me {
  return {
    id: auth.user.id,
    email: auth.user.email,
    fullName: auth.user.fullName,
    organization: {
      id: auth.organization.id,
      name: auth.organization.name,
      timezone: auth.organization.timezone,
    },
    roles: auth.roles.map((role) => ({
      id: role.id,
      key: role.key,
      name: role.name,
      siteId: role.siteId,
      dataScope: role.dataScope,
    })),
    permissions: auth.permissions,
    employee: auth.employee
      ? {
          id: auth.employee.id,
          employeeCode: auth.employee.employeeCode,
          firstName: auth.employee.firstName,
          lastName: auth.employee.lastName,
          departmentId: auth.employee.departmentId,
          siteId: auth.employee.siteId,
        }
      : null,
    mfaEnabled: auth.user.mfaEnabled,
    mfaEnrollmentRequired: auth.mfaEnrollmentRequired,
    mustChangePassword: auth.user.mustChangePassword,
  };
}

type AccountRow = NonNullable<Awaited<ReturnType<typeof repository.findUserByEmail>>>;

function lockRemainingSeconds(user: { lockedUntil: Date | null }): number {
  if (!user.lockedUntil) return 0;
  return Math.max(0, Math.ceil((user.lockedUntil.getTime() - Date.now()) / 1000));
}

/**
 * Counts a failed credential check (wrong password or wrong MFA code). The fifth consecutive
 * failure locks the account. Always throws.
 */
async function registerFailure(user: AccountRow, reason: string): Promise<never> {
  // The counter is reset when an account is locked (and on every successful login), so failures
  // from before an expired lock never count against the user again.
  const failures = await repository.incrementFailedLogins(user.id);
  const context = { organizationId: user.organizationId, actorUserId: user.id };

  if (failures >= MAX_FAILED_LOGINS) {
    const lockedUntil = new Date(Date.now() + LOCKOUT_SECONDS * 1000);
    await repository.lockUser(user.id, lockedUntil);
    await audit.record(context, {
      action: 'auth.account_locked',
      entityType: 'user',
      entityId: user.id,
      metadata: { reason, failedAttempts: failures, lockedUntil },
    });
    throw new AccountLockedError(LOCKOUT_SECONDS);
  }

  await audit.record(context, {
    action: 'auth.login_failed',
    entityType: 'user',
    entityId: user.id,
    metadata: { reason, failedAttempts: failures },
  });
  throw new InvalidCredentialsError(
    reason === 'invalid_mfa_code' ? 'Invalid verification code' : 'Invalid email or password',
  );
}

async function assertNotLocked(user: AccountRow): Promise<void> {
  const remaining = lockRemainingSeconds(user);
  if (remaining <= 0) return;
  await audit.record(
    { organizationId: user.organizationId, actorUserId: user.id },
    {
      action: 'auth.login_failed',
      entityType: 'user',
      entityId: user.id,
      metadata: { reason: 'account_locked' },
    },
  );
  throw new AccountLockedError(remaining);
}

/** Creates the session, resets the failure counters and writes the audit row — atomically. */
async function issueSession(user: AccountRow, meta: SessionMeta, viaMfa: boolean): Promise<IssuedSession> {
  const { session, refreshToken } = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
    const created = await createSession(tx, {
      userId: user.id,
      organizationId: user.organizationId,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
    });
    await audit.record(
      { tx, organizationId: user.organizationId, actorUserId: user.id },
      {
        action: 'auth.login_succeeded',
        entityType: 'session',
        entityId: created.session.id,
        metadata: { mfa: viaMfa },
      },
    );
    return created;
  });

  const auth = await authenticateSession(session.id);
  return {
    auth,
    accessToken: signAccessToken({
      userId: user.id,
      sessionId: session.id,
      organizationId: user.organizationId,
    }),
    refresh: { token: refreshToken, expiresAt: session.expiresAt },
  };
}

export async function login(body: LoginBody, meta: SessionMeta): Promise<LoginResult> {
  const account = await repository.findUserByEmail(body.email);
  if (!account) return failUnknownAddress(body.email, body.password);

  return oneAttemptAtATime(account.id, async () => {
    // Re-read: an attempt that was queued behind others must see what they left behind.
    const user = await repository.findUserById(account.id);
    if (!user) return failUnknownAddress(body.email, body.password);

    await assertNotLocked(user);

    const passwordOk = await verifyPassword(user.passwordHash, body.password);
    if (!passwordOk) return registerFailure(user, 'invalid_password');

    if (user.status !== 'ACTIVE') {
      // Same answer as a wrong password: the status of an account is not disclosed.
      await audit.record(
        { organizationId: user.organizationId, actorUserId: user.id },
        {
          action: 'auth.login_failed',
          entityType: 'user',
          entityId: user.id,
          metadata: { reason: 'user_disabled' },
        },
      );
      throw new InvalidCredentialsError();
    }
    if (user.organization.status !== 'ACTIVE') {
      await audit.record(
        { organizationId: user.organizationId, actorUserId: user.id },
        {
          action: 'auth.login_failed',
          entityType: 'user',
          entityId: user.id,
          metadata: { reason: 'organization_suspended' },
        },
      );
      throw new ForbiddenError('This organization is suspended');
    }

    if (user.mfaEnabled && user.mfaSecretEncrypted) {
      return { kind: 'mfa', mfaToken: signMfaToken(user.id) };
    }
    return { kind: 'session', ...(await issueSession(user, meta, false)) };
  });
}

export async function verifyMfa(body: MfaVerifyBody, meta: SessionMeta): Promise<IssuedSession> {
  const expired = () => new InvalidCredentialsError('The sign-in attempt expired; please sign in again');
  const claims = verifyMfaToken(body.mfaToken);
  if (!claims) throw expired();

  return oneAttemptAtATime(claims.userId, async () => {
    const user = await repository.findUserById(claims.userId);
    if (!user || user.status !== 'ACTIVE' || user.organization.status !== 'ACTIVE') throw expired();
    if (!user.mfaEnabled || !user.mfaSecretEncrypted) throw expired();
    await assertNotLocked(user);

    const secret = secretBox.decryptString(user.mfaSecretEncrypted, { aad: mfaAad(user.id) });
    if (!(await consumeLoginCode(user.id, secret, body.code))) {
      return registerFailure(user, 'invalid_mfa_code');
    }
    // The password proof is single-use: a token that already led to a session is spent.
    if (!(await ephemeral.consumeOnce(`mfa-token:${claims.tokenId}`, MFA_TOKEN_TTL_SECONDS))) throw expired();

    return issueSession(user, meta, true);
  });
}

/**
 * Rotates the refresh token. See REFRESH_REUSE_GRACE_SECONDS for the re-use policy.
 * `refresh: null` in the result means "keep the refresh cookie you have" (grace-window case).
 */
export async function refresh(refreshToken: string | undefined, meta: SessionMeta): Promise<RefreshResult> {
  if (!refreshToken) throw new UnauthenticatedError();
  const presentedHash = hashRefreshToken(refreshToken);
  const now = new Date();

  const current = await prisma.session.findUnique({ where: { refreshTokenHash: presentedHash } });
  if (current) {
    if (current.revokedAt !== null) throw new SessionRevokedError();
    if (current.expiresAt.getTime() <= now.getTime()) throw new UnauthenticatedError('Session expired');

    const nextToken = generateRefreshToken(current.id);
    const expiresAt = nextSessionExpiry(current.createdAt, now);
    // Compare-and-swap on the hash: of two simultaneous refreshes exactly one rotates.
    const rotated = await prisma.session.updateMany({
      where: { id: current.id, refreshTokenHash: presentedHash, revokedAt: null },
      data: {
        refreshTokenHash: hashRefreshToken(nextToken),
        previousRefreshTokenHash: presentedHash,
        lastUsedAt: now,
        expiresAt,
        ipAddress: meta.ipAddress ?? null,
        userAgent: meta.userAgent?.slice(0, 512) ?? null,
      },
    });
    if (rotated.count === 1) {
      const auth = await authenticateSession(current.id);
      return { auth, accessToken: accessTokenFor(auth), refresh: { token: nextToken, expiresAt } };
    }
    // Lost the race: our token has just become the "previous" one — handled below.
  }

  const previous = await prisma.session.findFirst({ where: { previousRefreshTokenHash: presentedHash } });
  if (previous) {
    if (previous.revokedAt !== null) throw new SessionRevokedError();

    const rotatedAt = previous.lastUsedAt?.getTime() ?? 0;
    if (now.getTime() - rotatedAt <= REFRESH_REUSE_GRACE_SECONDS * 1000) {
      const auth = await authenticateSession(previous.id);
      return { auth, accessToken: accessTokenFor(auth), refresh: null };
    }
    // A rotated token came back outside the grace window: assume it was stolen.
    return revokeAfterReuse(previous);
  }

  // Neither the current nor the previous token. If it is nevertheless a token this API issued
  // for a session (its MAC says so), it was superseded two or more rotations ago: somebody
  // else has been refreshing with a copy. End the session for both parties.
  //
  // A session that has never rotated has no superseded token, so a mismatch there is not re-use:
  // it is what a replaced AUTH_REFRESH_SECRET or a hand-edited row looks like, and it stays a
  // plain 401 that leaves the session row alone.
  const sessionId = refreshTokenSession(refreshToken);
  const superseded = sessionId ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
  if (!superseded || superseded.previousRefreshTokenHash === null) throw new UnauthenticatedError();
  if (superseded.revokedAt !== null) throw new SessionRevokedError();
  if (superseded.expiresAt.getTime() <= now.getTime()) throw new UnauthenticatedError('Session expired');
  return revokeAfterReuse(superseded);
}

async function revokeAfterReuse(session: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<never> {
  const revoked = await prisma.$transaction(async (tx) => {
    const done = await revokeSession(tx, session.id, 'refresh_token_reuse');
    if (done) {
      await audit.record(
        { tx, organizationId: session.organizationId, actorUserId: session.userId },
        { action: 'auth.refresh_reuse_detected', entityType: 'session', entityId: session.id },
      );
    }
    return done;
  });
  if (revoked) {
    realtime.disconnectSession(session.id);
    await userAccessEvents.emit({ userId: session.userId, reason: 'signed_out', sessionId: session.id });
  }
  throw new SessionRevokedError();
}

function accessTokenFor(auth: AuthContext): string {
  return signAccessToken({
    userId: auth.principal.userId,
    sessionId: auth.principal.sessionId,
    organizationId: auth.principal.organizationId,
  });
}

/** Resolves the session a logout request refers to: the refresh cookie's session, if any. */
export async function findSessionByRefreshToken(
  refreshToken: string | undefined,
): Promise<{ id: string; userId: string; organizationId: string } | null> {
  if (!refreshToken) return null;
  return prisma.session.findUnique({
    where: { refreshTokenHash: hashRefreshToken(refreshToken) },
    select: { id: true, userId: true, organizationId: true },
  });
}

export async function logout(session: { id: string; userId: string; organizationId: string }): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const revoked = await revokeSession(tx, session.id, 'logout');
    if (revoked) {
      await audit.record(
        { tx, organizationId: session.organizationId, actorUserId: session.userId },
        { action: 'auth.logout', entityType: 'session', entityId: session.id },
      );
    }
  });
  realtime.disconnectSession(session.id);
  // Whatever else was handed out to this login session ends with it (live-view stream sessions).
  await userAccessEvents.emit({ userId: session.userId, reason: 'signed_out', sessionId: session.id });
}

export async function changePassword(auth: AuthContext, body: ChangePasswordBody): Promise<void> {
  const user = await repository.findUserById(auth.user.id);
  if (!user) throw new UnauthenticatedError();

  if (!(await verifyPassword(user.passwordHash, body.currentPassword))) {
    throw new InvalidCredentialsError('Current password is incorrect');
  }
  if (body.newPassword === body.currentPassword) {
    throw new ValidationError([
      { path: 'newPassword', message: 'New password must be different from the current password' },
    ]);
  }

  const passwordHash = await hashPassword(body.newPassword);
  const revokedSessionIds = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null },
    });
    const revoked = await revokeUserSessions(tx, user.id, 'password_changed', {
      exceptSessionId: auth.principal.sessionId,
    });
    await audit.record(tx, {
      action: 'auth.password_changed',
      entityType: 'user',
      entityId: user.id,
      metadata: { revokedSessions: revoked.length },
    });
    return revoked;
  });
  for (const sessionId of revokedSessionIds) {
    realtime.disconnectSession(sessionId);
    await userAccessEvents.emit({ userId: user.id, reason: 'signed_out', sessionId });
  }
}

export async function mfaSetup(auth: AuthContext): Promise<{ otpauthUrl: string; secret: string }> {
  if (auth.user.mfaEnabled) {
    throw new ConflictError(
      'Multi-factor authentication is already enabled; disable it before setting it up again',
    );
  }
  const secret = authenticator.generateSecret(20);
  await prisma.user.update({
    where: { id: auth.user.id },
    data: {
      mfaEnabled: false,
      mfaSecretEncrypted: secretBox.encryptToString(secret, { aad: mfaAad(auth.user.id) }),
    },
  });
  await audit.record(prisma, {
    action: 'auth.mfa_setup_started',
    entityType: 'user',
    entityId: auth.user.id,
  });
  return { otpauthUrl: authenticator.keyuri(auth.user.email, MFA_ISSUER, secret), secret };
}

export async function mfaEnable(auth: AuthContext, code: string): Promise<void> {
  const user = await repository.findUserById(auth.user.id);
  if (!user) throw new UnauthenticatedError();
  if (user.mfaEnabled) throw new ConflictError('Multi-factor authentication is already enabled');
  if (!user.mfaSecretEncrypted) {
    throw new ConflictError('Start the setup first (POST /auth/mfa/setup)');
  }
  const secret = secretBox.decryptString(user.mfaSecretEncrypted, { aad: mfaAad(user.id) });
  if (!totp.check(code, secret)) throw new InvalidCredentialsError('Invalid verification code');

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: true } });
    await audit.record(tx, { action: 'auth.mfa_enabled', entityType: 'user', entityId: user.id });
  });
}

export async function mfaDisable(auth: AuthContext, body: MfaDisableBody): Promise<void> {
  const user = await repository.findUserById(auth.user.id);
  if (!user) throw new UnauthenticatedError();
  if (!user.mfaEnabled || !user.mfaSecretEncrypted) {
    throw new ConflictError('Multi-factor authentication is not enabled');
  }
  const passwordOk = await verifyPassword(user.passwordHash, body.password);
  const secret = secretBox.decryptString(user.mfaSecretEncrypted, { aad: mfaAad(user.id) });
  const codeOk = totp.check(body.code, secret);
  if (!passwordOk || !codeOk) throw new InvalidCredentialsError('Invalid password or verification code');

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: false, mfaSecretEncrypted: null } });
    await audit.record(tx, { action: 'auth.mfa_disabled', entityType: 'user', entityId: user.id });
  });
}
