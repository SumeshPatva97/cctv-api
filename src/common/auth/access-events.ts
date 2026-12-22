import { logger } from '../logger';

/**
 * In-process notification that a user's access changed in a way that already ended (or
 * reshaped) their login sessions: the account was disabled, role grants changed, an admin
 * revoked the sessions or reset the password, or a role the user holds was edited.
 *
 * Emit it AFTER the transaction committed, next to `realtime.disconnectUser(userId)`.
 * Feature modules subscribe to end whatever else they handed out to that user (the streaming
 * module revokes live stream sessions and kicks the viewers). The identity modules stay unaware
 * of who listens.
 *
 * Single process only, like the realtime hub: with several API instances the subscribers'
 * own periodic sweeps are the safety net.
 */

export type UserAccessChangeReason =
  | 'user_disabled'
  | 'roles_changed'
  | 'role_updated'
  | 'sessions_revoked'
  | 'password_reset'
  /** ONE login session ended (sign-out, password change elsewhere, refresh-token reuse). */
  | 'signed_out';

export type UserAccessChange = {
  userId: string;
  reason: UserAccessChangeReason;
  /** With `signed_out`: the login session that ended. The user's other sessions live on. */
  sessionId?: string;
};

type Listener = (change: UserAccessChange) => void | Promise<void>;

const listeners = new Set<Listener>();

export const userAccessEvents = {
  /** Subscribes; returns the unsubscribe function. */
  on(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /**
   * Notifies every subscriber and resolves when all of them finished. Never rejects: a failing
   * subscriber is logged and must not turn an already committed change into an error response.
   */
  async emit(change: UserAccessChange): Promise<void> {
    await Promise.all(
      [...listeners].map(async (listener) => {
        try {
          await listener(change);
        } catch (error) {
          logger.error(
            { err: error, userId: change.userId, reason: change.reason },
            'user access listener failed',
          );
        }
      }),
    );
  },
};
