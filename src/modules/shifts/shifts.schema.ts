import {
  idParams,
  localTimeSchema,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';
import { BREAK_TYPES, breakPolicySchema } from './shifts.rules';

const recordStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);

const breakPolicyResponseSchema = z
  .object({
    paidBreakTypes: z.array(z.enum(BREAK_TYPES)),
    paidBreakMinutesCap: z.number().int().nullable(),
  })
  .openapi('BreakPolicy');

export const shiftSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    startLocalTime: z.string().openapi({ example: '09:00' }),
    endLocalTime: z.string().openapi({ example: '18:00' }),
    isOvernight: z.boolean().openapi({ description: 'end <= start: the shift ends on the next local day' }),
    workDays: z.array(z.number().int()).openapi({ description: 'ISO weekdays, 1 = Monday … 7 = Sunday' }),
    lateGraceMinutes: z.number().int(),
    breakPolicy: breakPolicyResponseSchema,
    scheduledMinutes: z.number().int(),
    assignedEmployeeCount: z
      .number()
      .int()
      .openapi({ description: 'Employees whose assignment to this shift is effective today' }),
    status: recordStatusSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Shift');
export type ShiftDto = z.infer<typeof shiftSchema>;

export const shiftParamsSchema = idParams('shiftId');
export type ShiftParams = z.infer<typeof shiftParamsSchema>;

export const listShiftsQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['name', 'startLocalTime', 'createdAt'], 'name:asc'),
  q: searchQuerySchema,
  status: recordStatusSchema.optional(),
});
export type ListShiftsQuery = z.infer<typeof listShiftsQuerySchema>;

const nameSchema = z.string().trim().min(1).max(100);
const workDaysSchema = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .transform((days) => [...new Set(days)].sort((a, b) => a - b))
  .openapi({ type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, example: [1, 2, 3, 4, 5] });
const graceSchema = z.number().int().min(0).max(240);

const differentTimes = (body: { startLocalTime?: string; endLocalTime?: string }) =>
  body.startLocalTime === undefined ||
  body.endLocalTime === undefined ||
  body.startLocalTime !== body.endLocalTime;
const differentTimesIssue = { path: ['endLocalTime'], message: 'End time must differ from the start time' };

export const createShiftBodySchema = z
  .object({
    name: nameSchema,
    startLocalTime: localTimeSchema,
    endLocalTime: localTimeSchema,
    workDays: workDaysSchema,
    lateGraceMinutes: graceSchema.optional(),
    breakPolicy: breakPolicySchema.optional(),
  })
  .strict()
  .refine(differentTimes, differentTimesIssue)
  .openapi('CreateShiftRequest');
export type CreateShiftBody = z.infer<typeof createShiftBodySchema>;

export const updateShiftBodySchema = z
  .object({
    name: nameSchema.optional(),
    startLocalTime: localTimeSchema.optional(),
    endLocalTime: localTimeSchema.optional(),
    workDays: workDaysSchema.optional(),
    lateGraceMinutes: graceSchema.optional(),
    breakPolicy: breakPolicySchema.optional(),
    status: recordStatusSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .refine(differentTimes, differentTimesIssue)
  .openapi('UpdateShiftRequest');
export type UpdateShiftBody = z.infer<typeof updateShiftBodySchema>;
