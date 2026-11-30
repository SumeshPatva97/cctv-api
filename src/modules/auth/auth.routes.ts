import { Router } from 'express';
import { requireSession } from '../../common/auth/middleware';
import { createRateLimiter, loginRateLimiter } from '../../common/middleware/rate-limit';
import { validate } from '../../common/validation';
import * as controller from './auth.controller';
import {
  changePasswordBodySchema,
  loginBodySchema,
  mfaDisableBodySchema,
  mfaEnableBodySchema,
  mfaVerifyBodySchema,
} from './auth.schema';

/**
 * /api/v1/auth — the only endpoints reachable while the password-change / MFA-enrolment gates
 * are closed, hence `requireSession` (no gates) instead of `requireAuth`.
 */
export const authRouter = Router();

const loginLimiter = loginRateLimiter();
// Password / TOTP re-checks of an already signed-in user: bound guessing per user.
const credentialCheckLimiter = createRateLimiter({
  name: 'auth-credential-check',
  windowSeconds: 15 * 60,
  limit: 10,
  key: 'user',
  skipSuccessfulRequests: true,
});

authRouter.get('/csrf', controller.csrf);
authRouter.post('/login', loginLimiter, validate({ body: loginBodySchema }), controller.login);
authRouter.post('/mfa/verify', loginLimiter, validate({ body: mfaVerifyBodySchema }), controller.mfaVerify);
authRouter.post('/refresh', controller.refresh);
authRouter.post('/logout', controller.logout);
authRouter.get('/me', requireSession, controller.me);
authRouter.post(
  '/change-password',
  requireSession,
  credentialCheckLimiter,
  validate({ body: changePasswordBodySchema }),
  controller.changePassword,
);
authRouter.post('/mfa/setup', requireSession, controller.mfaSetup);
authRouter.post(
  '/mfa/enable',
  requireSession,
  credentialCheckLimiter,
  validate({ body: mfaEnableBodySchema }),
  controller.mfaEnable,
);
authRouter.post(
  '/mfa/disable',
  requireSession,
  credentialCheckLimiter,
  validate({ body: mfaDisableBodySchema }),
  controller.mfaDisable,
);
