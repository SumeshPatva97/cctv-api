export { requireAuth, requireSession, requirePermission, getAuth, getPrincipal } from './middleware';
export { grantsWith, hasPermission, permissionsOf, siteAccessFor } from './principal';
export type { PermissionCheckOptions, Principal, PrincipalGrant } from './principal';
export {
  assertEmployeeInScope,
  cameraScopeWhere,
  employeeScopeWhere,
  isCameraInScope,
  isEmployeeInScope,
} from './scope';
export {
  DATA_SCOPES,
  PERMISSION_CATALOG,
  PERMISSION_KEYS,
  SUPER_ADMIN_ROLE_KEY,
  SYSTEM_ROLES,
  SYSTEM_ROLE_KEYS,
  isPermissionKey,
} from './permissions';
export type { DataScope, PermissionKey, SystemRoleDefinition, SystemRoleKey } from './permissions';
export { authenticateAccessToken, authenticateSession, buildAuthContext } from './authenticate';
export type { AuthContext, AuthRole } from './authenticate';
export { ensureSystemRoles, syncPermissionCatalog } from './catalog';
export { hashPassword, verifyPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './password';
