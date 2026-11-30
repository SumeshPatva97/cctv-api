import { DATA_SCOPES } from '../../common/auth/permissions';
import { emailSchema, passwordSchema, uuidSchema, z } from '../../common/validation';

export const loginBodySchema = z
  .object({
    email: emailSchema,
    // Deliberately not the password policy: existing accounts must always be able to try to log in.
    password: z.string().min(1).max(1024).openapi({ format: 'password' }),
  })
  .strict()
  .openapi('LoginRequest');
export type LoginBody = z.infer<typeof loginBodySchema>;

const totpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Code must be 6 digits')
  .openapi({ example: '123456' });

export const mfaVerifyBodySchema = z
  .object({ mfaToken: z.string().min(1).max(2048), code: totpCodeSchema })
  .strict()
  .openapi('MfaVerifyRequest');
export type MfaVerifyBody = z.infer<typeof mfaVerifyBodySchema>;

export const changePasswordBodySchema = z
  .object({ currentPassword: z.string().min(1).max(1024), newPassword: passwordSchema })
  .strict()
  .openapi('ChangePasswordRequest');
export type ChangePasswordBody = z.infer<typeof changePasswordBodySchema>;

export const mfaEnableBodySchema = z.object({ code: totpCodeSchema }).strict().openapi('MfaEnableRequest');
export type MfaEnableBody = z.infer<typeof mfaEnableBodySchema>;

export const mfaDisableBodySchema = z
  .object({ password: z.string().min(1).max(1024), code: totpCodeSchema })
  .strict()
  .openapi('MfaDisableRequest');
export type MfaDisableBody = z.infer<typeof mfaDisableBodySchema>;

/** No body expected (refresh, logout, mfa/setup). */
export const emptyBodySchema = z.object({}).passthrough();

// ───────────── responses ─────────────

export const meSchema = z
  .object({
    id: uuidSchema,
    email: z.string(),
    fullName: z.string(),
    organization: z.object({ id: uuidSchema, name: z.string(), timezone: z.string() }),
    roles: z.array(
      z.object({
        id: uuidSchema,
        key: z.string().nullable(),
        name: z.string(),
        siteId: uuidSchema.nullable(),
        dataScope: z.enum(DATA_SCOPES),
      }),
    ),
    permissions: z.array(z.string()).openapi({
      description: 'Union of permission keys across all grants (UI hint only; the API enforces)',
    }),
    employee: z
      .object({
        id: uuidSchema,
        employeeCode: z.string(),
        firstName: z.string(),
        lastName: z.string(),
        departmentId: uuidSchema.nullable(),
        siteId: uuidSchema.nullable(),
      })
      .nullable(),
    mfaEnabled: z.boolean(),
    mfaEnrollmentRequired: z.boolean(),
    mustChangePassword: z.boolean(),
  })
  .openapi('Me');
export type Me = z.infer<typeof meSchema>;

export const csrfResponseSchema = z.object({ csrfToken: z.string() }).openapi('CsrfToken');

export const sessionResponseSchema = z.object({ user: meSchema }).openapi('SessionResponse');

export const loginResponseSchema = z
  .union([
    sessionResponseSchema,
    z.object({ mfaRequired: z.literal(true), mfaToken: z.string() }).openapi('MfaChallenge'),
  ])
  .openapi('LoginResponse');

export const mfaSetupResponseSchema = z
  .object({ otpauthUrl: z.string(), secret: z.string() })
  .openapi('MfaSetupResponse');
