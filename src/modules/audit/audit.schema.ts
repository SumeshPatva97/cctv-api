import {
  dateOrDateTimeSchema,
  jsonObjectSchema,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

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
