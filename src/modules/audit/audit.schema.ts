import {
  jsonObjectSchema,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

/** `from` / `to` accept a calendar date (YYYY-MM-DD, organization timezone) or an ISO 8601 timestamp. */
const dateOrDateTimeSchema = z
  .string()
  .trim()
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}$/.test(value) || z.string().datetime({ offset: true }).safeParse(value).success,
    'Must be a date (YYYY-MM-DD) or an ISO 8601 timestamp',
  )
  .openapi({ example: '2026-11-30' });

export const listAuditLogsQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['createdAt'], 'createdAt:desc'),
  q: searchQuerySchema,
  from: dateOrDateTimeSchema.optional(),
  to: dateOrDateTimeSchema.optional(),
  actorUserId: uuidSchema.optional(),
  action: z.string().trim().min(1).max(100).optional(),
  entityType: z.string().trim().min(1).max(100).optional(),
  entityId: z.string().trim().min(1).max(100).optional(),
});
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

export const auditLogSchema = z
  .object({
    id: uuidSchema,
    action: z.string().openapi({ example: 'user.created' }),
    entityType: z.string(),
    entityId: z.string().nullable(),
    actor: z.object({ id: uuidSchema, fullName: z.string(), email: z.string() }).nullable(),
    metadata: jsonObjectSchema.nullable(),
    requestId: z.string().nullable(),
    ipAddress: z.string().nullable(),
    createdAt: timestampSchema,
  })
  .openapi('AuditLog');
export type AuditLogDto = z.infer<typeof auditLogSchema>;
