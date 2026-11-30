import {
  emailSchema,
  idParams,
  paginationQuerySchema,
  passwordSchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

const userStatusSchema = z.enum(['ACTIVE', 'DISABLED']);

export const roleGrantSchema = z
  .object({
    roleId: uuidSchema,
    siteId: uuidSchema.nullable().default(null).openapi({ description: 'null = organization-wide grant' }),
  })
  .strict()
  .openapi('RoleGrant');
export type RoleGrantInput = z.infer<typeof roleGrantSchema>;

const roleGrantsSchema = z
  .array(roleGrantSchema)
  .max(50)
  .superRefine((grants, ctx) => {
    const seen = new Set<string>();
    grants.forEach((grant, index) => {
      const id = `${grant.roleId}:${grant.siteId ?? '*'}`;
      if (seen.has(id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: 'Duplicate role grant' });
      }
      seen.add(id);
    });
  });

export const userSchema = z
  .object({
    id: uuidSchema,
    email: z.string(),
    fullName: z.string(),
    status: userStatusSchema,
    mfaEnabled: z.boolean(),
    mustChangePassword: z.boolean(),
    lastLoginAt: timestampSchema.nullable(),
    roles: z.array(
      z.object({
        id: uuidSchema,
        key: z.string().nullable(),
        name: z.string(),
        siteId: uuidSchema.nullable(),
      }),
    ),
    employee: z
      .object({ id: uuidSchema, employeeCode: z.string(), firstName: z.string(), lastName: z.string() })
      .nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('User');
export type UserDto = z.infer<typeof userSchema>;

export const userParamsSchema = idParams('userId');
export type UserParams = z.infer<typeof userParamsSchema>;

export const listUsersQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['fullName', 'email', 'createdAt', 'lastLoginAt'], 'fullName:asc'),
  q: searchQuerySchema,
  status: userStatusSchema.optional(),
  roleId: uuidSchema.optional(),
});
export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

const fullNameSchema = z.string().trim().min(1).max(200);

export const createUserBodySchema = z
  .object({
    email: emailSchema,
    fullName: fullNameSchema,
    password: passwordSchema,
    roles: roleGrantsSchema,
    employeeId: uuidSchema.nullable().optional(),
  })
  .strict()
  .openapi('CreateUserRequest');
export type CreateUserBody = z.infer<typeof createUserBodySchema>;

export const updateUserBodySchema = z
  .object({
    fullName: fullNameSchema.optional(),
    status: userStatusSchema.optional(),
    roles: roleGrantsSchema.optional(),
    employeeId: uuidSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateUserRequest');
export type UpdateUserBody = z.infer<typeof updateUserBodySchema>;

export const resetPasswordBodySchema = z
  .object({ newPassword: passwordSchema })
  .strict()
  .openapi('ResetPasswordRequest');
export type ResetPasswordBody = z.infer<typeof resetPasswordBodySchema>;
