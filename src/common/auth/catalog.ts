import type { Role } from '@prisma/client';
import type { DbClient } from '../db/prisma';
import { PERMISSION_CATALOG, SYSTEM_ROLES, type SystemRoleKey } from './permissions';

/**
 * Idempotent writers for the permission catalog and the per-organization system roles.
 * Used by prisma/seed.ts, by organization bootstrap and by the test factories, so the three
 * can never drift apart.
 */

/** Upserts every catalog permission and removes keys that no longer exist. */
export async function syncPermissionCatalog(db: DbClient): Promise<void> {
  for (const permission of PERMISSION_CATALOG) {
    await db.permission.upsert({
      where: { key: permission.key },
      create: { key: permission.key, description: permission.description },
      update: { description: permission.description },
    });
  }
  await db.permission.deleteMany({ where: { key: { notIn: PERMISSION_CATALOG.map((p) => p.key) } } });
}

/**
 * Creates or repairs the six system roles of an organization so they match the contract
 * exactly (name, data scope, privileged flag and permission set).
 * Requires the permission catalog to be present (`syncPermissionCatalog`).
 */
export async function ensureSystemRoles(
  db: DbClient,
  organizationId: string,
): Promise<Record<SystemRoleKey, Role>> {
  const permissions = await db.permission.findMany({ select: { id: true, key: true } });
  const permissionIdByKey = new Map(permissions.map((p) => [p.key, p.id]));
  const roles = {} as Record<SystemRoleKey, Role>;

  for (const definition of SYSTEM_ROLES) {
    const data = {
      name: definition.name,
      description: definition.description,
      dataScope: definition.dataScope,
      isPrivileged: definition.isPrivileged,
      isSystem: true,
    };
    const role = await db.role.upsert({
      where: { organizationId_key: { organizationId, key: definition.key } },
      create: { organizationId, key: definition.key, ...data },
      update: data,
    });

    const wantedIds = definition.permissions.map((key) => {
      const id = permissionIdByKey.get(key);
      if (!id)
        throw new Error(`Permission "${key}" is missing from the catalog; run syncPermissionCatalog first`);
      return id;
    });
    await db.rolePermission.deleteMany({ where: { roleId: role.id, permissionId: { notIn: wantedIds } } });
    await db.rolePermission.createMany({
      data: wantedIds.map((permissionId) => ({ roleId: role.id, permissionId })),
      skipDuplicates: true,
    });
    roles[definition.key] = role;
  }
  return roles;
}
