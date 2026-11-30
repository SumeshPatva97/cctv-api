import { z } from '../validation/zod';

/** Validated shape of organizations.settings (docs/API-CONTRACT.md §4). */
export const organizationSettingsSchema = z
  .object({
    enforceMfaForPrivilegedRoles: z.boolean(),
    defaultLateGraceMinutes: z.number().int().min(0).max(240),
    auditRetentionDays: z.number().int().min(30).max(3650),
    cameraNoticeText: z.string().max(2000),
  })
  .strict();

export type OrganizationSettings = z.infer<typeof organizationSettingsSchema>;

export const DEFAULT_ORGANIZATION_SETTINGS: OrganizationSettings = Object.freeze({
  enforceMfaForPrivilegedRoles: false,
  defaultLateGraceMinutes: 10,
  auditRetentionDays: 365,
  cameraNoticeText: '',
});

/**
 * Reads the stored JSON defensively: unknown keys are dropped and missing/invalid keys fall
 * back to defaults, so every consumer always sees the complete settings object.
 */
export function parseOrganizationSettings(raw: unknown): OrganizationSettings {
  const source =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const result: Record<string, unknown> = { ...DEFAULT_ORGANIZATION_SETTINGS };
  for (const key of Object.keys(DEFAULT_ORGANIZATION_SETTINGS) as Array<keyof OrganizationSettings>) {
    const field = organizationSettingsSchema.shape[key].safeParse(source[key]);
    if (field.success) result[key] = field.data;
  }
  return result as OrganizationSettings;
}
