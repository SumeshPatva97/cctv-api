import type { AuthContext } from '../../common/auth/authenticate';

export type IssuedSession = {
  auth: AuthContext;
  accessToken: string;
  refresh: { token: string; expiresAt: Date };
};

export type LoginResult = ({ kind: 'session' } & IssuedSession) | { kind: 'mfa'; mfaToken: string };

export type RefreshResult = {
  auth: AuthContext;
  accessToken: string;
  /** null → the refresh cookie already held by the browser stays valid (grace-window refresh). */
  refresh: { token: string; expiresAt: Date } | null;
};
