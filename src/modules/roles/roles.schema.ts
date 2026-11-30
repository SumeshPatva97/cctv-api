import { DATA_SCOPES, PERMISSION_KEYS } from '../../common/auth/permissions';
import {
  idParams,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

const dataScopeSchema = z.enum(DATA_SCOPES);
const permissionKeySchema = z.enum(PERMISSION_KEYS);

export const roleSchema = z
  .object({
    id: uuidSchema,
    key: z.string().nullable().openapi({ description: 'Stable key of a system role; null for custom roles' }),
    name: z.string(),
    description: z.string().nullable(),
    dataScope: dataScopeSchema,
    isSystem: z.boolean(),
    isPrivileged: z.boolean(),
    permissions: z.array(z.string()),
    userCount: z.number().int(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Role');
export type RoleDto = z.infer<typeof roleSchema>;

export const roleParamsSchema = idParams('roleId');
export type RoleParams = z.infer<typeof roleParamsSchema>;

export const listRolesQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['name', 'createdAt'], 'name:asc'),
  q: searchQuerySchema,
});
export type ListRolesQuery = z.infer<typeof listRolesQuerySchema>;

const nameSchema = z.string().trim().min(1).max(100);
const descriptionSchema = z.string().trim().max(500);
const permissionsSchema = z
  .array(permissionKeySchema)
  .max(PERMISSION_KEYS.length)
  .transform((keys) => [...new Set(keys)]);

export const createRoleBodySchema = z
  .object({
    name: nameSchema,
    description: descriptionSchema.nullable().optional(),
    dataScope: dataScopeSchema,
    isPrivileged: z.boolean().optional(),
    permissions: permissionsSchema,
  })
  .strict()
  .openapi('CreateRoleRequest');
export type CreateRoleBody = z.infer<typeof createRoleBodySchema>;

export const updateRoleBodySchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    dataScope: dataScopeSchema.optional(),
    isPrivileged: z.boolean().optional(),
    permissions: permissionsSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateRoleRequest');
export type UpdateRoleBody = z.infer<typeof updateRoleBodySchema>;
