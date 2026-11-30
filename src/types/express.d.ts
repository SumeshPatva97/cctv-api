import type { AuthContext } from '../common/auth/authenticate';
import type { Principal } from '../common/auth/principal';
import type { ValidatedRequest } from '../common/validation/validate';

declare global {
  namespace Express {
    interface Request {
      /** Request id (`req_…`), also sent back as `X-Request-Id`. */
      requestId: string;
      /** Set by `requireAuth` / `requireSession`. */
      principal?: Principal;
      /** Full authentication context (user, organization, roles, gates). */
      auth?: AuthContext;
      /** Parsed request parts produced by `validate()`. */
      validated?: ValidatedRequest;
    }
  }
}

export {};
