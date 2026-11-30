import { organizationSettingsSchema } from '../../common/organization/settings';
import { timezoneSchema, uuidSchema, z } from '../../common/validation';

export const organizationSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    timezone: z.string().openapi({ example: 'Asia/Kolkata' }),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    settings: organizationSettingsSchema,
  })
  .openapi('Organization');
export type OrganizationDto = z.infer<typeof organizationSchema>;

export const updateOrganizationBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    timezone: timezoneSchema.optional(),
    settings: organizationSettingsSchema.partial().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateOrganizationRequest');
export type UpdateOrganizationBody = z.infer<typeof updateOrganizationBodySchema>;
