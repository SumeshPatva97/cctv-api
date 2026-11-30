import {
  idParams,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  timezoneSchema,
  uuidSchema,
  z,
} from '../../common/validation';

const recordStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);

export const siteSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    address: z.string().nullable(),
    timezone: z
      .string()
      .nullable()
      .openapi({ description: 'Falls back to the organization timezone when null' }),
    status: recordStatusSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Site');
export type SiteDto = z.infer<typeof siteSchema>;

export const siteParamsSchema = idParams('siteId');
export type SiteParams = z.infer<typeof siteParamsSchema>;

export const listSitesQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['name', 'createdAt'], 'name:asc'),
  q: searchQuerySchema,
  status: recordStatusSchema.optional(),
});
export type ListSitesQuery = z.infer<typeof listSitesQuerySchema>;

const nameSchema = z.string().trim().min(1).max(200);
const addressSchema = z.string().trim().max(500);

export const createSiteBodySchema = z
  .object({
    name: nameSchema,
    address: addressSchema.nullable().optional(),
    timezone: timezoneSchema.nullable().optional(),
  })
  .strict()
  .openapi('CreateSiteRequest');
export type CreateSiteBody = z.infer<typeof createSiteBodySchema>;

export const updateSiteBodySchema = z
  .object({
    name: nameSchema.optional(),
    address: addressSchema.nullable().optional(),
    timezone: timezoneSchema.nullable().optional(),
    status: recordStatusSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateSiteRequest');
export type UpdateSiteBody = z.infer<typeof updateSiteBodySchema>;
