import {
  idParams,
  isoDateSchema,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

const employeeStatusSchema = z.enum(['ACTIVE', 'INACTIVE', 'TERMINATED']);

export const employeeSchema = z
  .object({
    id: uuidSchema,
    employeeCode: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    jobTitle: z.string().nullable(),
    status: employeeStatusSchema,
    hireDate: isoDateSchema.nullable(),
    terminationDate: isoDateSchema.nullable(),
    departmentId: uuidSchema.nullable(),
    department: z.object({ id: uuidSchema, name: z.string() }).nullable(),
    managerId: uuidSchema.nullable(),
    manager: z.object({ id: uuidSchema, firstName: z.string(), lastName: z.string() }).nullable(),
    siteId: uuidSchema.nullable(),
    site: z.object({ id: uuidSchema, name: z.string() }).nullable(),
    userId: uuidSchema.nullable(),
    user: z.object({ id: uuidSchema, email: z.string(), status: z.enum(['ACTIVE', 'DISABLED']) }).nullable(),
    currentShift: z
      .object({
        assignmentId: uuidSchema,
        shiftId: uuidSchema,
        name: z.string(),
        startLocalTime: z.string(),
        endLocalTime: z.string(),
      })
      .nullable()
      .openapi({ description: "Assignment effective today (the employee's local date)" }),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Employee');
export type EmployeeDto = z.infer<typeof employeeSchema>;

export const shiftAssignmentSchema = z
  .object({
    id: uuidSchema,
    employeeId: uuidSchema,
    shiftId: uuidSchema,
    shift: z.object({
      id: uuidSchema,
      name: z.string(),
      startLocalTime: z.string(),
      endLocalTime: z.string(),
    }),
    effectiveFrom: isoDateSchema,
    effectiveTo: isoDateSchema.nullable().openapi({ description: 'Inclusive last day; null = open-ended' }),
    createdAt: timestampSchema,
  })
  .openapi('ShiftAssignment');
export type ShiftAssignmentDto = z.infer<typeof shiftAssignmentSchema>;

export const employeeParamsSchema = idParams('employeeId');
export type EmployeeParams = z.infer<typeof employeeParamsSchema>;
export const assignmentParamsSchema = idParams('employeeId', 'assignmentId');
export type AssignmentParams = z.infer<typeof assignmentParamsSchema>;

export const listEmployeesQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['employeeCode', 'lastName', 'createdAt'], 'employeeCode:asc'),
  q: searchQuerySchema,
  status: employeeStatusSchema.optional(),
  departmentId: uuidSchema.optional(),
  siteId: uuidSchema.optional(),
  managerId: uuidSchema.optional(),
});
export type ListEmployeesQuery = z.infer<typeof listEmployeesQuerySchema>;

const codeSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .regex(/^[A-Za-z0-9._-]+$/, 'Only letters, digits, dot, dash and underscore are allowed');
const nameSchema = z.string().trim().min(1).max(100);
const contactEmailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((value) => value.toLowerCase())
  .openapi({ type: 'string', format: 'email' });
const phoneSchema = z
  .string()
  .trim()
  .min(3)
  .max(32)
  .regex(/^[0-9+()\-.\s]+$/, 'Invalid phone number');
const jobTitleSchema = z.string().trim().min(1).max(150);

const baseFields = {
  email: contactEmailSchema.nullable().optional(),
  phone: phoneSchema.nullable().optional(),
  jobTitle: jobTitleSchema.nullable().optional(),
  departmentId: uuidSchema.nullable().optional(),
  managerId: uuidSchema.nullable().optional(),
  siteId: uuidSchema.nullable().optional(),
  hireDate: isoDateSchema.nullable().optional(),
  status: employeeStatusSchema.optional(),
};

export const createEmployeeBodySchema = z
  .object({ employeeCode: codeSchema, firstName: nameSchema, lastName: nameSchema, ...baseFields })
  .strict()
  .openapi('CreateEmployeeRequest');
export type CreateEmployeeBody = z.infer<typeof createEmployeeBodySchema>;

export const updateEmployeeBodySchema = z
  .object({
    employeeCode: codeSchema.optional(),
    firstName: nameSchema.optional(),
    lastName: nameSchema.optional(),
    ...baseFields,
    terminationDate: isoDateSchema.nullable().optional(),
    userId: uuidSchema
      .nullable()
      .optional()
      .openapi({ description: 'Link (uuid) or unlink (null) the login' }),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateEmployeeRequest');
export type UpdateEmployeeBody = z.infer<typeof updateEmployeeBodySchema>;

export const createAssignmentBodySchema = z
  .object({
    shiftId: uuidSchema,
    effectiveFrom: isoDateSchema,
    effectiveTo: isoDateSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => !body.effectiveTo || body.effectiveTo >= body.effectiveFrom, {
    path: ['effectiveTo'],
    message: 'Must not be before effectiveFrom',
  })
  .openapi('CreateShiftAssignmentRequest');
export type CreateAssignmentBody = z.infer<typeof createAssignmentBodySchema>;
