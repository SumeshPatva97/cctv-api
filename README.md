# cctv-api

API of the CCTV operations + workforce attendance CRM: Node.js 24, Express 5, TypeScript (strict),
Prisma 6 / PostgreSQL 18, Zod, Socket.IO. A modular monolith — one deployable, one module per
feature.

- **API contract:** [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md) (frozen) → generated [`openapi/openapi.yaml`](openapi/openapi.yaml)
- **Database contract:** [`prisma/schema.prisma`](prisma/schema.prisma) + [`docs/DATABASE-CONSTRAINTS.md`](docs/DATABASE-CONSTRAINTS.md)
- **Streaming (MediaMTX):** `docs/STREAMING.md`, `docker/mediamtx/`, `scripts/streaming/` (owned by the streaming work stream)

## Status

| Area                                                                                                                                             | State                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Foundation: config, errors, validation, logging, CSRF/CORS, rate limits, idempotency, audit, crypto, realtime hub, health, OpenAPI, test harness | done (Phase A)                                  |
| Identity: `/auth/*`, `/organization`, `/sites`, `/users`, `/roles`, `/permissions`, `/audit-logs`                                                | done (Phase A)                                  |
| `departments`, `employees`, `shifts`, `attendance`, `dashboard`, `reports`, `cameras`, `streaming`                                               | registered placeholders → `501 NOT_IMPLEMENTED` |

## Quick start (Windows / PowerShell)

Prerequisites: Node.js 24, PostgreSQL 18 on `localhost:5433` with user `app` / password `app` and the
databases `cctv_crm`, `cctv_crm_test`, `cctv_crm_shadow` (or `docker compose up -d`, see below).
Redis and MediaMTX are optional.

```powershell
npm ci                         # installs and runs `prisma generate`
Copy-Item .env.example .env    # then replace the secrets (generator commands are in the file)
npm run db:migrate             # prisma migrate deploy
npm run db:seed                # demo organization + six logins (development only)
npm run dev                    # http://localhost:4000  (tsx watch)
```

Seed logins (development only, password `ChangeMe!12345`): `superadmin@demo.local`,
`admin@demo.local`, `manager@demo.local`, `operator@demo.local` (SECURITY_OPERATOR on "Head Office"
only), `employee@demo.local`, `auditor@demo.local`.

### Scripts

| Command                                           | What it does                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| `npm run dev`                                     | API with reload (`tsx watch`)                                                   |
| `npm run build` / `npm start`                     | Compile to `dist/` (CommonJS) / run the compiled server                         |
| `npm run lint` · `npm run typecheck` · `npm test` | ESLint (flat config, type-aware) · `tsc --noEmit` · Vitest (unit + integration) |
| `npm run format` / `format:check`                 | Prettier                                                                        |
| `npm run openapi:generate` / `openapi:check`      | Write / verify `openapi/openapi.yaml` (a test also fails when it is stale)      |
| `npm run db:migrate`                              | `prisma migrate deploy`                                                         |
| `npm run db:migrate:dev`                          | `prisma migrate dev` (create a new migration)                                   |
| `npm run db:seed` / `db:seed:prod`                | Seed via tsx / via the compiled `dist/seed/run.js`                              |
| `npm run db:drift`                                | Migrations vs `schema.prisma` (needs the `cctv_crm_shadow` database)            |

### Tests

`npm test` runs against a **real PostgreSQL database** (no Prisma mocking):
`TEST_DATABASE_URL`, default `postgresql://app:app@localhost:5433/cctv_crm_test`. The global setup
runs `prisma migrate deploy` on it; every integration test starts from truncated tables; files run
serially. The run refuses any database whose name does not contain `test`.

```powershell
$env:TEST_DATABASE_URL = 'postgresql://app:app@localhost:5433/my_other_test_db'; npm test
```

### Docker

```powershell
docker compose up -d                      # PostgreSQL 18 on 127.0.0.1:5433 (+ test and shadow databases)
docker compose --profile redis up -d      # optional Redis
docker compose --profile mediamtx up -d   # MediaMTX with docker/mediamtx/mediamtx.yml
docker build -t cctv-api:dev .            # production image (multi-stage, non-root, healthcheck)
```

> The Dockerfile and docker-compose.yml were written without Docker available on the authoring
> machine: the image tags were checked to exist, but **neither file has been built or run yet**.

## Configuration

Every variable is documented in [`.env.example`](.env.example) and validated at boot by
`src/config/env.ts` (Zod). The process refuses to start on a missing/malformed variable, and **in
production** additionally on: placeholder or short (< 32 chars) secrets, a weak encryption key,
`COOKIE_SECURE=false`, or a non-https `APP_ORIGIN`. Import `config` from `src/config` — never read
`process.env` elsewhere.

Redis is optional everywhere: without `REDIS_URL` rate-limit counters live in memory (fine for one
instance). Streaming is off unless `STREAMING_ENABLED=true`; nothing in attendance depends on it.

### Production bootstrap

```bash
npx prisma migrate deploy        # release step, not run by the server at start
ALLOW_PRODUCTION_SEED=bootstrap BOOTSTRAP_ADMIN_EMAIL=… BOOTSTRAP_ADMIN_PASSWORD=… node dist/seed/run.js
```

With `NODE_ENV=production` the seed refuses to run unless `ALLOW_PRODUCTION_SEED=bootstrap`, and then
creates only the permission catalog, the system roles and one super admin with
`mustChangePassword=true` (never demo data, never the development password). A new organization
is created with `enforceMfaForPrivilegedRoles=true`: after changing the password the super admin
must enrol TOTP (`/auth/mfa/setup` → `/auth/mfa/enable`) before anything outside `/auth` opens.

## Operations

Runbooks for the production stack in `deploy/` (written from the configuration, not yet
rehearsed on a real host): [Deployment](docs/ops/DEPLOYMENT.md) ·
[Backup and restore](docs/ops/BACKUP-RESTORE.md) · [Rollback](docs/ops/ROLLBACK.md) ·
[Monitoring](docs/ops/MONITORING.md) · [Secrets rotation](docs/ops/SECRETS-ROTATION.md) ·
[Incident response](docs/ops/INCIDENT-RESPONSE.md) · [Security policy](SECURITY.md)

## Architecture

```
src/
  app.ts            Express app built from the module registry (knows no feature)
  server.ts         HTTP + Socket.IO + jobs, graceful shutdown
  config/           Zod-validated environment
  common/
    errors/         AppError hierarchy = the contract's error codes
    middleware/     request id + access log, CSRF, error envelope, rate limits, idempotency
    validation/     validate(), pagination/sort schemas, shared field schemas, envelopes
    auth/           permissions, Principal, requireAuth/requirePermission, scope resolvers, sessions, tokens
    audit/          audit.record + metadata sanitizer
    crypto/         secretBox (AES-256-GCM, versioned keys), hashing helpers
    db/             PrismaClient singleton
    context/        AsyncLocalStorage request context
  modules/<name>/   *.routes · *.controller · *.service · *.repository · *.schema · index.ts
  modules/index.ts  THE module registry
  realtime/         Socket.IO hub + room naming
  jobs/             kernel housekeeping + module job runner
  integrations/     adapters to external systems (streaming gateway probe)
  openapi/          registry helpers, document builder, generator CLI
  seed/             seed logic (compiled, so it can run in the production image)
prisma/             schema, migrations, seed entry
tests/              unit/, integration/, helpers/ (factories, API client), setup/
```

Request pipeline: request id → access log → helmet → JSON/cookie parsers → request context →
root-mounted modules (`/health`, `/internal/mediamtx`) → `/api/v1`: CORS allowlist → CSRF →
module routers → 404 → error envelope.

Security properties worth knowing before you add code:

- **Nothing about authorization is cached.** Every authenticated request loads session, user,
  organization and role grants from the database. Disabling a user, changing roles or revoking a
  session is effective on the very next request; live sockets are dropped as well.
- **Tenant isolation:** the organization always comes from the session. A record of another
  organization — or outside the caller's scope — answers `404`, never `403`.
- **CSRF:** every `POST/PUT/PATCH/DELETE` under `/api/v1` needs `X-CSRF-Token` = `cctv_csrf` cookie
  (signed double submit) and, when an `Origin`/`Referer` is present, it must be in `APP_ORIGIN`.
- **`users:manage` / `roles:manage` cannot escalate:** you can only grant, revoke or put into a role
  what you hold organization-wide yourself, and only manage users within your own permissions.

---

## Kernel

Everything a feature module needs. Import from the paths shown (relative to `src/`).

### Auth — `common/auth`

```ts
import { requireAuth, requirePermission, getPrincipal, getAuth } from '../../common/auth';
import type { Principal, PrincipalGrant, PermissionKey } from '../../common/auth';

requireAuth: RequestHandler
// cookie cctv_at → session + user + grants from the DB. Sets req.principal / req.auth.
// 401 UNAUTHENTICATED | 401 SESSION_REVOKED | 403 PASSWORD_CHANGE_REQUIRED | 403 MFA_ENROLLMENT_REQUIRED

requirePermission(permission: PermissionKey | readonly PermissionKey[],   // array = ANY of
                  options?: { organizationWide?: boolean }): RequestHandler
// organizationWide: a site-limited grant is not enough (users, roles, sites, departments, shifts, audit, settings)

getPrincipal(req): Principal          // throws 401 if requireAuth did not run
getAuth(req): AuthContext             // + user, organization (incl. parsed settings, timezone), employee, roles

type Principal = {
  userId: string; organizationId: string; sessionId: string;
  employeeId: string | null;
  grants: readonly { roleId: string; roleKey: string | null; dataScope: 'ORGANIZATION' | 'TEAM' | 'SELF';
                     siteId: string | null; permissions: readonly string[] }[];
};

hasPermission(principal, permission | permission[], { organizationWide? }): boolean
grantsWith(principal, permission): PrincipalGrant[]
permissionsOf(principal, { organizationWide? }): string[]
siteAccessFor(principal, permission | permission[]): 'ALL' | string[]   // sites the permission is held for
```

`requirePermission` is only the coarse gate. Record-level access goes through the **scope resolvers**
(`common/auth/scope.ts`, also exported from `common/auth`), which implement the data-scope rules of
the contract and always pin `organizationId`:

```ts
employeeScopeWhere(principal, permission): Prisma.EmployeeWhereInput | null   // null = no access at all
isEmployeeInScope(db, principal, permission, employeeId): Promise<boolean>
assertEmployeeInScope(db, principal, permission, employeeId): Promise<Employee>
//   ForbiddenError when the permission is not held at all, NotFoundError when out of scope / other tenant
cameraScopeWhere(principal, permission): Prisma.CameraWhereInput | null       // excludes soft-deleted cameras
isCameraInScope(db, principal, permission, cameraId): Promise<boolean>

// typical use
const scope = employeeScopeWhere(principal, 'attendance:read');
if (!scope) throw new ForbiddenError();
const days = await prisma.attendanceDay.findMany({ where: { organizationId: principal.organizationId, employee: scope, ...filters } });
```

Catalog: `PERMISSION_CATALOG`, `PERMISSION_KEYS`, `SYSTEM_ROLES`, `PermissionKey`, `SystemRoleKey`
(`common/auth/permissions.ts`). Sessions: `revokeSession(db, id, reason)`,
`revokeUserSessions(db, userId, reason, { exceptSessionId? })` (`common/auth/sessions.ts`) — then call
`realtime.disconnectSession/User` after your transaction commits.

### Errors — `common/errors`

Throw from any layer; the error middleware renders `{ error: { code, message, requestId, details } }`.

| Class                                                                                                                                     | HTTP / code                    |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `ValidationError(details?)`                                                                                                               | 400 `VALIDATION_ERROR`         |
| `IdempotencyKeyRequiredError`                                                                                                             | 400 `IDEMPOTENCY_KEY_REQUIRED` |
| `UnauthenticatedError` · `InvalidCredentialsError` · `SessionRevokedError`                                                                | 401                            |
| `ForbiddenError` · `CsrfError` · `MfaEnrollmentRequiredError` · `PasswordChangeRequiredError`                                             | 403                            |
| `NotFoundError(message?)`                                                                                                                 | 404 `NOT_FOUND`                |
| `ConflictError(message?, details?)` · `InvalidStateTransitionError(message)` · `IdempotencyKeyReusedError` · `IdempotencyInProgressError` | 409                            |
| `UnprocessableError(message, details?)`                                                                                                   | 422 `UNPROCESSABLE`            |
| `AccountLockedError(retryAfterSeconds)`                                                                                                   | 423                            |
| `RateLimitedError(retryAfterSeconds)`                                                                                                     | 429 (+ `Retry-After`)          |
| `InternalError` · `NotImplementedError` · `StreamingUnavailableError`                                                                     | 500 · 501 · 503                |

Automatic mappings: `ZodError` → `VALIDATION_ERROR` with `{ path, message }`; Prisma `P2002` → `CONFLICT`
naming the field; `P2025` → `NOT_FOUND`; anything else → opaque `INTERNAL_ERROR` (logged with the
request id, never leaked). Express 5 forwards rejected promises, so `async` handlers just `throw`.

### Validation and envelopes — `common/validation`

```ts
import { z, validate, validatedBody, validatedQuery, validatedParams,
         paginationQuerySchema, sortSchema, searchQuerySchema, booleanQuerySchema,
         paginated, single, toSkipTake, toOrderBy,
         idParams, uuidSchema, emailSchema, passwordSchema, timezoneSchema,
         isoDateSchema, localTimeSchema, isoDateTimeSchema, timestampSchema } from '../../common/validation';

validate({ body?, query?, params? }): RequestHandler        // 400 VALIDATION_ERROR listing every issue
validatedBody<T>(req) / validatedQuery<T>(req) / validatedParams<T>(req)   // the parsed values

const listQuery = paginationQuerySchema.extend({            // page (1), pageSize (20, max 100)
  sort: sortSchema(['name', 'createdAt'], 'name:asc'),      // "field:asc|desc", allowlisted → { field, direction }
  q: searchQuerySchema,
});
paginated(items, { page, pageSize, total }, extraMeta?)     // → { data, meta: { page, pageSize, total, totalPages, ...extraMeta } }
single(data)                                                // → { data }
```

Always import `z` from `common/validation` (it carries the OpenAPI extension). Use `.strict()` on
request bodies so typos are rejected instead of silently ignored.

### Audit — `common/audit/audit`

```ts
import { audit } from '../../common/audit/audit';

await prisma.$transaction(async (tx) => {
  const row = await tx.department.create({ ... });
  await audit.record(tx, { action: 'department.created', entityType: 'department', entityId: row.id,
                           metadata: { after: { name: row.name } } });
});
// outside a request, or before authentication — explicit context (any field omitted falls back to the request):
await audit.record({ tx?, organizationId, actorUserId, requestId?, ipAddress? }, { action, entityType, entityId?, metadata? });
```

Actor, organization, request id and IP come from the request context (AsyncLocalStorage). Metadata is
sanitized: keys matching password / secret / token / hash / credential / authorization / cookie are
dropped at any depth. `audit_logs` is append-only at the database level. Convention:
`<entity>.<verb>`, `metadata: { before?, after?, reason? }`.

### Idempotency — `common/middleware/idempotency`

```ts
import { idempotent } from '../../common/middleware/idempotency';

router.post(
  '/check-in',
  requireAuth,
  requirePermission('attendance:self'),
  validate({ body: checkInSchema }),
  idempotent('attendance.check-in'),
  controller.checkIn,
);
```

Requires `Idempotency-Key` (8–128 chars of `[A-Za-z0-9_.:-]`) → else `400 IDEMPOTENCY_KEY_REQUIRED`.
Scope: organization + user + operation + key. Same key and same request (path + body) → stored
status/body replayed with `Idempotency-Replayed: true`; different request → `409 IDEMPOTENCY_KEY_REUSED`;
first request still running → `409 IDEMPOTENCY_IN_PROGRESS`. Results with status ≥ 500 are not stored;
4xx results are. Put it **after** `requireAuth` and `validate`. Keys are purged after 24 h.

### Crypto — `common/crypto`

```ts
import { secretBox, sha256Hex, hmacSha256Hex, randomToken, safeEqual, canonicalJson } from '../../common/crypto';

const { ciphertext, keyVersion } = secretBox.encrypt(plaintext, { aad?: `camera:${id}` });  // → camera_secrets.encrypted_config / key_version
secretBox.decrypt(ciphertext, keyVersion, { aad? }): string       // throws SecretBoxError
secretBox.encryptToString(plaintext, { aad? }) / decryptString(value, { aad? })   // "v<version>:<ciphertext>" for columns without key_version
secretBox.needsRotation(keyVersion): boolean
```

AES-256-GCM, envelope `base64(iv[12] || authTag[16] || ciphertext)`. Keys: `ENCRYPTION_KEY_V<n>`
(base64, 32 bytes); new data uses `ENCRYPTION_ACTIVE_KEY_VERSION`, older versions stay readable.

### Realtime — `realtime`

```ts
import { realtime, rooms } from '../../realtime';

realtime.emitToUser(userId, 'attendance.updated', payload);
realtime.emitToRoom(rooms.attendanceAll(orgId), 'attendance.updated', payload); // or an array of rooms
realtime.disconnectUser(userId);
realtime.disconnectSession(sessionId);

rooms.user(userId); // user:{userId}
rooms.attendanceAll(orgId); // org:{orgId}:attendance:all        organization-wide attendance:read (ORGANIZATION scope)
rooms.attendanceSite(orgId, siteId); // org:{orgId}:site:{siteId}:attendance
rooms.camerasAll(orgId); // org:{orgId}:cameras:all           organization-wide cameras:read
rooms.camerasSite(orgId, siteId); // org:{orgId}:site:{siteId}:cameras
rooms.correctionsReview(orgId); // org:{orgId}:corrections:review   organization-wide corrections:review (ORGANIZATION scope)
rooms.correctionsReviewSite(orgId, siteId); // org:{orgId}:site:{siteId}:corrections:review
```

Sockets authenticate with the `cctv_at` cookie; rooms are assigned by the server from the principal
(clients cannot subscribe). TEAM/SELF-scoped readers and explicit camera assignments get no room —
reach those users with `emitToUser`. Payloads are invalidation hints only. Emits are no-ops when no
server is attached (tests, scripts).

### Rate limiting — `common/middleware/rate-limit`

```ts
import { createRateLimiter, loginRateLimiter, exportRateLimiter,
         cameraTestRateLimiter, streamSessionRateLimiter } from '../../common/middleware/rate-limit';

router.post('/exports', requireAuth, exportRateLimiter(), ...);            // 10/min per user
router.post('/:id/test-connection', requireAuth, cameraTestRateLimiter(), ...);   // 10/min per user
router.post('/:id/stream-session', requireAuth, streamSessionRateLimiter(), ...); // 30/min per user
createRateLimiter({ name, windowSeconds, limit, key?: 'ip' | 'user' | (req) => string, skipSuccessfulRequests? })
```

Over the limit → `429 RATE_LIMITED` + `Retry-After`. Memory store by default, Redis when `REDIS_URL`
is set (fails open if Redis is unreachable). Place user-keyed limiters after `requireAuth`.

### Health

`GET /health/live` → `{ status: 'ok' }`. `GET /health/ready` → `{ status, checks: { database, redis,
streaming } }`, 503 only when the database is down. The streaming probe lives in
`integrations/streaming/gateway-health.ts`.

### Adding / filling in a module

All first-release modules are already registered in `src/modules/index.ts`; filling one in means
editing **only** `src/modules/<name>/`:

```ts
// src/modules/departments/index.ts
export const departmentsModule: ModuleDefinition = {
  name: 'departments',
  basePath: '/departments',          // → /api/v1/departments (CORS + CSRF + cookies)
  // mount: 'root',                  // bare app instead: no CSRF / cookie auth (machine callbacks) — authenticate yourself!
  router: departmentsRouter,
  registerOpenApi,                   // (registry) => void
  startJobs: ({ logger }) => { … },  // optional, called once after listen
  stopJobs: () => { … },             // optional, called on shutdown
};
```

OpenAPI — describe each endpoint next to the module and regenerate:

```ts
import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'post',
    path: '/departments',
    tags: ['Departments'],
    summary: 'Create a department',
    auth: 'session',
    permission: 'departments:manage',
    request: { body: createDepartmentBodySchema }, // also: params, query
    response: { status: 201, data: departmentSchema }, // or { status: 200, list: schema, meta? } | { status: 204 } | { raw }
    errors: ['CONFLICT'],
    idempotent: false,
  });
}
```

Then `npm run openapi:generate` and commit `openapi/openapi.yaml` (`tests/integration/openapi.test.ts`
fails while it is stale; add your operations to its expected list).

### Test helpers — `tests/helpers`

```ts
import { ApiClient, app, loginAs } from '../helpers/api';
import { prisma, auditRows, truncateAllTables } from '../helpers/db';
import { createOrganization, createSite, createRole, createUser, createUserWithRole, createEmployee,
         createDepartment, createCamera, principalFor, TEST_PASSWORD } from '../helpers/factories';

const org = await createOrganization({ timezone: 'Asia/Kolkata', settings: { … } });   // { organization, roles: Record<SystemRoleKey, Role> }
const site = await createSite(org.organization.id);
const user = await createUserWithRole(org, 'MANAGER', { siteId?: site.id });             // or createUser(orgId, { grants: [{ roleId, siteId? }] })
const employee = await createEmployee(org.organization.id, { userId: user.id, siteId: site.id, managerId?, departmentId? });

const client = await loginAs(user);                 // session + cctv_at / cctv_rt / cctv_csrf cookies, CSRF header on mutations
await client.post('/api/v1/attendance/check-in', {}).set('Idempotency-Key', crypto.randomUUID()).expect(201);
const principal = await principalFor(user.id);      // the Principal the API would build — for services/scope resolvers

const testApp = createApp({ modules: [...modules, { name: 'x', basePath: '/x', router }] });   // throwaway routes
const client2 = await loginAs(user, testApp);
```

Integration tests live in `tests/integration/` (tables truncated and rate limiters reset before each
test); unit tests in `tests/unit/` never touch the database.

## Conventions

- Module layers: routes (wiring only) → controller (HTTP mapping) → service (rules, transactions) →
  repository (explicit Prisma queries). No generic base repository.
- Every query is scoped by `principal.organizationId`; out-of-tenant/out-of-scope → `NotFoundError`.
- Mutations that matter are audited inside the same transaction.
- Timestamps are UTC ISO strings; dates `YYYY-MM-DD`; local times `HH:mm`; use `luxon` for zone math.
- Conventional commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`).
