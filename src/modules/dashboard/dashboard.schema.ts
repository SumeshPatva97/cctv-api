import { isoDateSchema, timestampSchema, uuidSchema, z } from '../../common/validation';

export const dashboardQuerySchema = z.object({
  date: isoDateSchema.optional().openapi({ description: 'Default: today in the organization timezone' }),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

export const dashboardSummarySchema = z
  .object({
    date: isoDateSchema,
    timezone: z.string(),
    generatedAt: timestampSchema,
    attendance: z
      .object({
        scheduled: z.number().int(),
        present: z
          .number()
          .int()
          .openapi({ description: 'Employees with a check-in on the date (includes late)' }),
        absent: z.number().int(),
        late: z.number().int(),
        onBreak: z.number().int(),
        working: z.number().int(),
        completed: z.number().int(),
        activeEmployees: z.number().int(),
      })
      .nullable()
      .openapi({ description: 'null without `attendance:read`' }),
    cameras: z
      .object({
        total: z.number().int(),
        online: z.number().int(),
        offline: z.number().int(),
        error: z.number().int(),
        disabled: z.number().int(),
        pending: z.number().int(),
      })
      .nullable()
      .openapi({ description: 'null without `cameras:read`' }),
    trend: z
      .array(
        z.object({
          date: isoDateSchema,
          present: z.number().int(),
          late: z.number().int(),
          absent: z.number().int(),
        }),
      )
      .nullable()
      .openapi({ description: 'Last 14 days ending on `date`; null without `attendance:read`' }),
    exceptions: z
      .array(
        z.object({
          attendanceDayId: uuidSchema.nullable(),
          employeeId: uuidSchema,
          employeeName: z.string(),
          type: z.enum(['LATE', 'ABSENT', 'FLAGGED', 'MISSING_CHECK_OUT']),
          detail: z.string(),
        }),
      )
      .nullable()
      .openapi({ description: 'At most 20; null without `attendance:read`' }),
    pendingCorrections: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'null without `corrections:review`' }),
    recentActivity: z
      .array(
        z.object({
          id: uuidSchema,
          action: z.string(),
          entityType: z.string(),
          entityId: z.string().nullable(),
          actorName: z.string().nullable(),
          createdAt: timestampSchema,
        }),
      )
      .nullable()
      .openapi({ description: 'Last 10 audit entries; null without `audit:read`' }),
  })
  .openapi('DashboardSummary');
export type DashboardSummaryDto = z.infer<typeof dashboardSummarySchema>;
