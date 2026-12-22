/**
 * Permission catalog and system-role definitions — exactly as in docs/API-CONTRACT.md §3.
 * The catalog is seeded into the global `permissions` table (see `syncPermissionCatalog`);
 * roles are sets of these keys.
 */

export const PERMISSION_CATALOG = [
  { key: 'dashboard:view', description: 'View the dashboard summary' },
  { key: 'employees:read', description: 'View employees within data scope' },
  { key: 'employees:manage', description: 'Create and update employees and shift assignments' },
  { key: 'departments:read', description: 'View departments' },
  { key: 'departments:manage', description: 'Create, update and archive departments' },
  { key: 'shifts:read', description: 'View shifts' },
  { key: 'shifts:manage', description: 'Create, update and archive shifts' },
  { key: 'attendance:self', description: 'Own check-in/out, breaks, history and correction requests' },
  { key: 'attendance:read', description: "View other employees' attendance within data scope" },
  { key: 'attendance:manage', description: 'Make admin attendance adjustments within data scope' },
  { key: 'corrections:review', description: 'Approve or reject correction requests within data scope' },
  { key: 'reports:view', description: 'View reports' },
  { key: 'reports:export', description: 'Export reports as CSV' },
  { key: 'cameras:read', description: 'List cameras, metadata and health within camera scope' },
  { key: 'cameras:view_live', description: 'Start live stream sessions within camera scope' },
  { key: 'cameras:manage', description: 'Register, update, delete and test cameras; manage assignments' },
  { key: 'sites:read', description: 'View sites' },
  { key: 'sites:manage', description: 'Create and update sites' },
  { key: 'users:read', description: 'View users and their role grants' },
  { key: 'users:manage', description: 'Create and update users and role grants' },
  { key: 'roles:read', description: 'View roles and permission sets' },
  { key: 'roles:manage', description: 'Create, update and delete custom roles' },
  { key: 'audit:read', description: 'View the audit log' },
  { key: 'settings:read', description: 'View organization settings' },
  { key: 'settings:manage', description: 'Update organization settings' },
] as const satisfies ReadonlyArray<{ key: string; description: string }>;

export type PermissionKey = (typeof PERMISSION_CATALOG)[number]['key'];

export const PERMISSION_KEYS = PERMISSION_CATALOG.map((p) => p.key) as [PermissionKey, ...PermissionKey[]];

const PERMISSION_KEY_SET: ReadonlySet<string> = new Set(PERMISSION_KEYS);

export function isPermissionKey(value: string): value is PermissionKey {
  return PERMISSION_KEY_SET.has(value);
}

export const DATA_SCOPES = ['ORGANIZATION', 'TEAM', 'SELF'] as const;
export type DataScope = (typeof DATA_SCOPES)[number];

/** How far a data scope reaches: a higher rank contains every lower one. */
export const DATA_SCOPE_RANK: Readonly<Record<DataScope, number>> = { SELF: 0, TEAM: 1, ORGANIZATION: 2 };

/**
 * Permissions whose reach is decided by the data scope of the role that grants them (employee
 * records and everything derived from them). For every other permission the scope is irrelevant.
 */
export const DATA_SCOPED_PERMISSIONS: ReadonlySet<string> = new Set<PermissionKey>([
  'employees:read',
  'employees:manage',
  'attendance:read',
  'attendance:manage',
  'corrections:review',
  'reports:view',
  'reports:export',
]);

/**
 * A role is privileged when its author flagged it OR when it can change other people's data or
 * the configuration (any `*:manage` permission). MFA enforcement follows this, so leaving the
 * flag off cannot exempt an administrative role from the second factor.
 */
export function isPrivilegedRole(role: { isPrivileged: boolean; permissions: Iterable<string> }): boolean {
  if (role.isPrivileged) return true;
  for (const key of role.permissions) if (key.endsWith(':manage')) return true;
  return false;
}

export const SYSTEM_ROLE_KEYS = [
  'SUPER_ADMIN',
  'ADMIN',
  'MANAGER',
  'SECURITY_OPERATOR',
  'EMPLOYEE',
  'AUDITOR',
] as const;
export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[number];

export type SystemRoleDefinition = {
  key: SystemRoleKey;
  name: string;
  description: string;
  dataScope: DataScope;
  isPrivileged: boolean;
  permissions: readonly PermissionKey[];
};

const ADMIN_EXCLUDED: ReadonlySet<PermissionKey> = new Set(['roles:manage', 'settings:manage']);

export const SYSTEM_ROLES: readonly SystemRoleDefinition[] = [
  {
    key: 'SUPER_ADMIN',
    name: 'Super Admin',
    description: 'Full access to every feature and setting of the organization',
    dataScope: 'ORGANIZATION',
    isPrivileged: true,
    permissions: PERMISSION_KEYS,
  },
  {
    key: 'ADMIN',
    name: 'Admin',
    description: 'Manages people, attendance and cameras; cannot change roles or organization settings',
    dataScope: 'ORGANIZATION',
    isPrivileged: true,
    permissions: PERMISSION_KEYS.filter((key) => !ADMIN_EXCLUDED.has(key)),
  },
  {
    key: 'MANAGER',
    name: 'Manager',
    description: 'Reviews attendance and corrections of their own team',
    dataScope: 'TEAM',
    isPrivileged: false,
    permissions: [
      'dashboard:view',
      'employees:read',
      'departments:read',
      'shifts:read',
      'attendance:self',
      'attendance:read',
      'corrections:review',
      'reports:view',
      'reports:export',
    ],
  },
  {
    key: 'SECURITY_OPERATOR',
    name: 'Security Operator',
    description: 'Monitors live cameras for the granted site(s)',
    dataScope: 'ORGANIZATION',
    isPrivileged: false,
    permissions: ['dashboard:view', 'cameras:read', 'cameras:view_live', 'attendance:self'],
  },
  {
    key: 'EMPLOYEE',
    name: 'Employee',
    description: 'Records own attendance and requests corrections',
    dataScope: 'SELF',
    isPrivileged: false,
    permissions: ['attendance:self'],
  },
  {
    key: 'AUDITOR',
    name: 'Auditor',
    description: 'Read-only access for audit and compliance',
    dataScope: 'ORGANIZATION',
    isPrivileged: false,
    permissions: [
      'dashboard:view',
      'employees:read',
      'departments:read',
      'shifts:read',
      'attendance:read',
      'reports:view',
      'cameras:read',
      'sites:read',
      'users:read',
      'roles:read',
      'audit:read',
      'settings:read',
    ],
  },
];

export const SUPER_ADMIN_ROLE_KEY: SystemRoleKey = 'SUPER_ADMIN';
