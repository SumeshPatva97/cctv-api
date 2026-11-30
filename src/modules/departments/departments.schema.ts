import {
  idParams,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

const recordStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);

export const departmentSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    description: z.string().nullable(),
    siteId: uuidSchema.nullable(),
    managerEmployeeId: uuidSchema.nullable(),
    manager: z.object({ id: uuidSchema, firstName: z.string(), lastName: z.string() }).nullable(),
    employeeCount: z
      .number()
      .int()
      .openapi({ description: 'Employees of the department with status ACTIVE' }),
    status: recordStatusSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Department');
export type DepartmentDto = z.infer<typeof departmentSchema>;

export const departmentParamsSchema = idParams('departmentId');
export type DepartmentParams = z.infer<typeof departmentParamsSchema>;

export const listDepartmentsQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['name', 'createdAt'], 'name:asc'),
  q: searchQuerySchema,
  status: recordStatusSchema.optional(),
  siteId: uuidSchema.optional(),
});
export type ListDepartmentsQuery = z.infer<typeof listDepartmentsQuerySchema>;

const nameSchema = z.string().trim().min(1).max(200);
const descriptionSchema = z.string().trim().max(500);

export const createDepartmentBodySchema = z
  .object({
    name: nameSchema,
    description: descriptionSchema.nullable().optional(),
    siteId: uuidSchema.nullable().optional(),
    managerEmployeeId: uuidSchema.nullable().optional(),
  })
  .strict()
  .openapi('CreateDepartmentRequest');
export type CreateDepartmentBody = z.infer<typeof createDepartmentBodySchema>;

export const updateDepartmentBodySchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    siteId: uuidSchema.nullable().optional(),
    managerEmployeeId: uuidSchema.nullable().optional(),
    status: recordStatusSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateDepartmentRequest');
export type UpdateDepartmentBody = z.infer<typeof updateDepartmentBodySchema>;
