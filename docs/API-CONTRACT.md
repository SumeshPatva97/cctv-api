# CCTV CRM — API Contract v1 (frozen for parallel development)

This is the working contract between `cctv-api` and `cctv-admin-panel`. The generated
`openapi/openapi.yaml` becomes the source of truth once the API modules exist; until then this
file is. Changes to shapes here must be recorded in the workspace `docs/DECISIONS.md`.

- Base path: `/api/v1`. JSON in, JSON out (except CSV export). API JSON is camelCase.
- All timestamps are ISO 8601 UTC strings (`2026-11-30T08:30:00.000Z`). Calendar dates are `YYYY-MM-DD`. Local times are `HH:mm`.
- IDs are UUID strings.
- Dev ports: API `http://localhost:4000`, web `http://localhost:5173`, Postgres `localhost:5433`, MediaMTX WebRTC `http://localhost:8889`, MediaMTX control `http://127.0.0.1:9997`.

## 1. Envelopes

Single resource: `{ "data": { ... } }`

List: `{ "data": [ ... ], "meta": { "page": 1, "pageSize": 20, "total": 57, "totalPages": 3 } }`

List query params (all lists): `page` (default 1), `pageSize` (default 20, max 100), `sort` (`field:asc|desc`, per-endpoint allowlist), `q` (free-text search where noted).

No-content success: HTTP 204.

Error (every non-2xx):

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Request validation failed", "requestId": "req_…", "details": [ { "path": "email", "message": "Invalid email address" } ] } }
```

| HTTP | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Zod validation failed (`details[]` = `{ path, message }`) |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | Missing/invalid `Idempotency-Key` header |
| 401 | `UNAUTHENTICATED` | No/expired/invalid access cookie — client should try `/auth/refresh` once |
| 401 | `INVALID_CREDENTIALS` | Bad email/password or bad MFA code |
| 401 | `SESSION_REVOKED` | Session revoked/refresh re-use detected — client must go to login |
| 403 | `FORBIDDEN` | Authenticated but lacks permission/scope |
| 403 | `CSRF_FAILED` | Missing/mismatched CSRF token |
| 403 | `MFA_ENROLLMENT_REQUIRED` | Org enforces MFA for this user; only `/auth/*` allowed until enrolled |
| 403 | `PASSWORD_CHANGE_REQUIRED` | `mustChangePassword` is set; only `/auth/*` allowed |
| 404 | `NOT_FOUND` | Missing **or outside caller's tenant/scope** (never reveal existence) |
| 409 | `CONFLICT` | Unique/overlap violations (`details` names the field) |
| 409 | `INVALID_STATE_TRANSITION` | Attendance state machine rejection (message is user-readable) |
| 409 | `IDEMPOTENCY_KEY_REUSED` | Same key, different request body |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | First request with this key still running |
| 422 | `UNPROCESSABLE` | Semantically invalid (e.g. export too large, camera target not allowed) |
| 423 | `ACCOUNT_LOCKED` | Too many failed logins (`details[0].retryAfterSeconds`) |
| 429 | `RATE_LIMITED` | Rate limit hit (`Retry-After` header) |
| 500 | `INTERNAL_ERROR` | Unexpected; no internals leaked |
| 503 | `STREAMING_UNAVAILABLE` | Media gateway unreachable (camera endpoints only; never affects attendance) |

Every response carries `X-Request-Id`.

## 2. Authentication, session and CSRF

Browser sessions use cookies (set by the API, `credentials: "include"` on every fetch):

| Cookie | Flags | Purpose |
|---|---|---|
| `cctv_at` | HttpOnly, SameSite=Lax, Secure (prod), Path=/ | Access JWT, 15 min |
| `cctv_rt` | HttpOnly, SameSite=Lax, Secure (prod), Path=/api/v1/auth | Opaque refresh token, 7 days, rotated on every refresh |
| `cctv_csrf` | **readable**, SameSite=Lax, Secure (prod), Path=/ | CSRF token (double submit) |

CSRF: every `POST/PUT/PATCH/DELETE` must send header `X-CSRF-Token` equal to the `cctv_csrf` cookie (including login/refresh/logout). `GET /auth/csrf` issues the cookie and returns `{ data: { csrfToken } }`; the web app calls it at boot. The API also rejects mutations whose `Origin` is not in the allowlist.

Client refresh flow: on `401 UNAUTHENTICATED` → `POST /auth/refresh` once (single-flight) → retry original request; if refresh fails → clear state and go to `/login`.

| Method | Endpoint | Auth | Body → Response |
|---|---|---|---|
| GET | `/auth/csrf` | public | → `{ csrfToken }` |
| POST | `/auth/login` | public | `{ email, password }` → `{ user: Me }` **or** `{ mfaRequired: true, mfaToken }` |
| POST | `/auth/mfa/verify` | public | `{ mfaToken, code }` → `{ user: Me }` |
| POST | `/auth/refresh` | refresh cookie | → `{ user: Me }` (rotates cookies) |
| POST | `/auth/logout` | session | → 204 (revokes session, clears cookies) |
| GET | `/auth/me` | session | → `Me` |
| POST | `/auth/change-password` | session | `{ currentPassword, newPassword }` → 204 (revokes other sessions) |
| POST | `/auth/mfa/setup` | session | → `{ otpauthUrl, secret }` (TOTP, not yet enabled) |
| POST | `/auth/mfa/enable` | session | `{ code }` → 204 |
| POST | `/auth/mfa/disable` | session | `{ password, code }` → 204 |

Password policy: min 10 chars, max 128. Login lockout: 5 consecutive failures → locked 15 min (`423`). Login is also IP rate-limited.

```ts
type Me = {
  id: string; email: string; fullName: string;
  organization: { id: string; name: string; timezone: string };
  roles: { id: string; key: string | null; name: string; siteId: string | null; dataScope: "ORGANIZATION" | "TEAM" | "SELF" }[];
  permissions: string[];            // union of permission keys across all grants (UI hint only; API enforces)
  employee: { id: string; employeeCode: string; firstName: string; lastName: string; departmentId: string | null; siteId: string | null } | null;
  mfaEnabled: boolean; mfaEnrollmentRequired: boolean; mustChangePassword: boolean;
};
```

## 3. Permission model

Permission keys (catalog is seeded; roles are sets of keys):

| Key | Grants |
|---|---|
| `dashboard:view` | `GET /dashboard/summary` (sections filtered by other permissions) |
| `employees:read` / `employees:manage` | Read / create+update employees and shift assignments |
| `departments:read` / `departments:manage` | Departments |
| `shifts:read` / `shifts:manage` | Shifts |
| `attendance:self` | Own check-in/out, breaks, history, own correction requests (requires a linked employee record) |
| `attendance:read` | Other employees' attendance within data scope |
| `attendance:manage` | Admin adjustments within data scope |
| `corrections:review` | Approve/reject correction requests within data scope (never one's own) |
| `reports:view` / `reports:export` | Reports JSON / CSV export |
| `cameras:read` | List cameras, metadata, health (within camera scope) |
| `cameras:view_live` | Issue stream sessions (within camera scope) |
| `cameras:manage` | Register/update/delete cameras, test connection, assignments |
| `sites:read` / `sites:manage` | Sites |
| `users:read` / `users:manage` | Users and role grants |
| `roles:read` / `roles:manage` | Roles and permission sets |
| `audit:read` | Audit log viewer |
| `settings:read` / `settings:manage` | Organization settings |

**Data scope (workforce records: employees, attendance, corrections, reports).** Each role has `dataScope`; each grant (`user_roles` row) optionally has `siteId`. For a permission `P`, the caller's scope is the union over all grants whose role contains `P`:
- `ORGANIZATION` + no site → every employee in the organization.
- `ORGANIZATION` + site → employees whose `siteId` equals the grant's site.
- `TEAM` → the caller's own employee record, employees whose `managerId` is the caller's employee, and employees in departments whose `managerEmployeeId` is the caller's employee (intersected with the site if the grant has one).
- `SELF` → the caller's own employee record.

**Camera scope.** A camera is visible for permission `P` if the caller has a grant containing `P` that is organization-wide, or whose `siteId` equals the camera's site, **or** the caller has `P` through any grant and an explicit `camera_assignments` row for that camera. Site-restricted operators cannot see or stream unassigned cameras of other sites; out-of-scope camera IDs return `404`.

Non-workforce admin resources (users, roles, sites, departments, shifts, audit, settings) require an organization-wide grant of the permission.

System roles (seeded, immutable):

| key | dataScope | privileged | Permissions |
|---|---|---|---|
| `SUPER_ADMIN` | ORGANIZATION | yes | all |
| `ADMIN` | ORGANIZATION | yes | all except `roles:manage`, `settings:manage` |
| `MANAGER` | TEAM | no | `dashboard:view`, `employees:read`, `departments:read`, `shifts:read`, `attendance:self`, `attendance:read`, `corrections:review`, `reports:view`, `reports:export` |
| `SECURITY_OPERATOR` | ORGANIZATION | no | `dashboard:view`, `cameras:read`, `cameras:view_live`, `attendance:self` |
| `EMPLOYEE` | SELF | no | `attendance:self` |
| `AUDITOR` | ORGANIZATION | no | `dashboard:view`, `employees:read`, `departments:read`, `shifts:read`, `attendance:read`, `reports:view`, `cameras:read`, `sites:read`, `users:read`, `roles:read`, `audit:read`, `settings:read` |

Seed logins (development only, password `ChangeMe!12345` for all): `superadmin@demo.local`, `admin@demo.local`, `manager@demo.local`, `operator@demo.local`, `employee@demo.local`, `auditor@demo.local`.

## 4. Organization, sites, users, roles

```ts
type Organization = { id; name; timezone; status: "ACTIVE" | "SUSPENDED";
  settings: { enforceMfaForPrivilegedRoles: boolean; defaultLateGraceMinutes: number; auditRetentionDays: number; cameraNoticeText: string } };
type Site = { id; name; address: string | null; timezone: string | null; status: "ACTIVE" | "ARCHIVED"; createdAt; updatedAt };
type RoleGrant = { roleId: string; siteId: string | null };
type User = { id; email; fullName; status: "ACTIVE" | "DISABLED"; mfaEnabled: boolean; mustChangePassword: boolean; lastLoginAt: string | null;
  roles: { id: string; key: string | null; name: string; siteId: string | null }[];
  employee: { id: string; employeeCode: string; firstName: string; lastName: string } | null; createdAt; updatedAt };
type Role = { id; key: string | null; name; description: string | null; dataScope; isSystem: boolean; isPrivileged: boolean; permissions: string[]; userCount: number; createdAt; updatedAt };
type Permission = { key: string; description: string };
```

| Method | Endpoint | Permission | Notes |
|---|---|---|---|
| GET | `/organization` | `settings:read` | → `Organization` |
| PATCH | `/organization` | `settings:manage` | `{ name?, timezone?, settings? (partial) }` |
| GET | `/sites` | `sites:read` | filters `status`, `q`; also readable by anyone with `cameras:read`/`employees:read` for pickers |
| POST | `/sites` | `sites:manage` | `{ name, address?, timezone? }` |
| GET/PATCH | `/sites/:siteId` | `sites:read` / `sites:manage` | PATCH `{ name?, address?, timezone?, status? }` |
| GET | `/users` | `users:read` | filters `q`, `status`, `roleId` |
| POST | `/users` | `users:manage` | `{ email, fullName, password, roles: RoleGrant[], employeeId? }` (sets `mustChangePassword`) |
| GET/PATCH | `/users/:userId` | `users:read` / `users:manage` | PATCH `{ fullName?, status?, roles?: RoleGrant[], employeeId?: string \| null }` — disabling or changing roles revokes the user's sessions |
| POST | `/users/:userId/reset-password` | `users:manage` | `{ newPassword }` → 204; sets `mustChangePassword`, revokes sessions |
| POST | `/users/:userId/reset-mfa` | `users:manage` | → 204 |
| POST | `/users/:userId/revoke-sessions` | `users:manage` | → 204 |
| GET | `/roles` | `roles:read` | (also allowed with `users:read` for pickers) |
| POST | `/roles` | `roles:manage` | `{ name, description?, dataScope, isPrivileged?, permissions: string[] }` |
| GET/PATCH/DELETE | `/roles/:roleId` | `roles:read` / `roles:manage` | System roles: 409 on PATCH/DELETE. DELETE with users assigned: 409 |
| GET | `/permissions` | `roles:read` | → `Permission[]` (unpaginated) |

A user cannot disable themselves, remove their own last `SUPER_ADMIN` grant, or leave the organization with zero active super admins (409).

## 5. Departments, employees, shifts

```ts
type Department = { id; name; description: string | null; siteId: string | null; managerEmployeeId: string | null;
  manager: { id; firstName; lastName } | null; employeeCount: number; status: "ACTIVE" | "ARCHIVED"; createdAt; updatedAt };
type Employee = { id; employeeCode; firstName; lastName; email: string | null; phone: string | null; jobTitle: string | null;
  status: "ACTIVE" | "INACTIVE" | "TERMINATED"; hireDate: string | null; terminationDate: string | null;
  departmentId: string | null; department: { id; name } | null;
  managerId: string | null; manager: { id; firstName; lastName } | null;
  siteId: string | null; site: { id; name } | null;
  userId: string | null; user: { id; email; status } | null;
  currentShift: { assignmentId; shiftId; name; startLocalTime; endLocalTime } | null;   // assignment effective today
  createdAt; updatedAt };
type Shift = { id; name; startLocalTime: string; endLocalTime: string; isOvernight: boolean; workDays: number[]; // ISO 1=Mon…7=Sun
  lateGraceMinutes: number; breakPolicy: { paidBreakTypes: ("MEAL"|"REST"|"OTHER")[]; paidBreakMinutesCap: number | null };
  scheduledMinutes: number; assignedEmployeeCount: number; status: "ACTIVE" | "ARCHIVED"; createdAt; updatedAt };
type ShiftAssignment = { id; employeeId; shiftId; shift: { id; name; startLocalTime; endLocalTime }; effectiveFrom: string; effectiveTo: string | null; createdAt };
```

| Method | Endpoint | Permission | Notes |
|---|---|---|---|
| GET | `/departments` | `departments:read` | filters `q`, `status`, `siteId` |
| POST | `/departments` | `departments:manage` | `{ name, description?, siteId?, managerEmployeeId? }` |
| GET/PATCH/DELETE | `/departments/:departmentId` | read / manage | DELETE archives (409 if active employees remain) |
| GET | `/employees` | `employees:read` (scoped) | filters `q` (name/code/email), `status`, `departmentId`, `siteId`, `managerId`; sort `employeeCode`, `lastName`, `createdAt` |
| POST | `/employees` | `employees:manage` | `{ employeeCode, firstName, lastName, email?, phone?, jobTitle?, departmentId?, managerId?, siteId?, hireDate?, status? }` |
| GET | `/employees/me` | any session with linked employee | own `Employee` (404 if no employee record) |
| GET/PATCH | `/employees/:employeeId` | read / manage (scoped) | PATCH any create field + `terminationDate`, `userId` (link/unlink login) |
| GET | `/employees/:employeeId/shift-assignments` | `employees:read` (scoped) or own | → `ShiftAssignment[]` |
| POST | `/employees/:employeeId/shift-assignments` | `employees:manage` | `{ shiftId, effectiveFrom, effectiveTo? }` — closes the currently open assignment the day before `effectiveFrom`; overlap → 409 |
| DELETE | `/employees/:employeeId/shift-assignments/:assignmentId` | `employees:manage` | only future-dated assignments; otherwise 409 (end them via a new assignment) |
| GET | `/shifts` | `shifts:read` | filters `q`, `status` |
| POST | `/shifts` | `shifts:manage` | `{ name, startLocalTime, endLocalTime, workDays, lateGraceMinutes?, breakPolicy? }` |
| GET/PATCH/DELETE | `/shifts/:shiftId` | read / manage | DELETE archives (409 while it has current/future assignments) |

Employees are never hard-deleted; set `status`.

## 6. Attendance

State machine (per employee): `NOT_STARTED → WORKING ⇄ ON_BREAK`, `WORKING → COMPLETED`, `COMPLETED → WORKING` (a second session on the same day is allowed). Invalid transitions → `409 INVALID_STATE_TRANSITION`.

- Server clock is authoritative for `occurredAt`. `clientTime` is stored as context only.
- All four action endpoints require header `Idempotency-Key` (8–128 chars, UUID recommended). Same key + same body → the original response is replayed (header `Idempotency-Replayed: true`).
- Work date: local date of check-in in the employee's site timezone (else organization timezone); if the previous local day's assigned shift is overnight and the check-in falls before that shift's end, the work date is the previous day.
- `net = Σ completed session durations − deducted breaks`; breaks whose type is in the shift's `paidBreakTypes` are not deducted, up to `paidBreakMinutesCap` per day (null = no cap); with no shift every break is deducted.
- Late: first check-in later than shift start + `lateGraceMinutes` on a scheduled day.
- Checking out with an open break ends the break at the same instant.

```ts
type AttendanceState = "NOT_STARTED" | "WORKING" | "ON_BREAK" | "COMPLETED";
type Break = { id; workSessionId; breakType: "MEAL" | "REST" | "OTHER"; startedAt; endedAt: string | null; durationSeconds: number | null };
type WorkSession = { id; startedAt; endedAt: string | null; source; siteId: string | null; voidedAt: string | null; durationSeconds: number | null; breaks: Break[] };
type AttendanceEvent = { id; eventType: "CHECK_IN"|"CHECK_OUT"|"BREAK_START"|"BREAK_END"|"ADMIN_ADJUSTMENT"; occurredAt; receivedAt; clientReportedAt: string | null;
  source: "EMPLOYEE_MANUAL"|"ADMIN_MANUAL"|"SYSTEM"; actor: { id; fullName } | null; note: string | null; metadata: unknown | null };
type AttendanceDay = { id; employeeId; employee: { id; employeeCode; firstName; lastName; departmentId: string | null; departmentName: string | null };
  localWorkDate: string; timezone: string; shift: { id; name; startLocalTime; endLocalTime } | null;
  status: "IN_PROGRESS" | "COMPLETED"; firstCheckInAt: string | null; lastCheckOutAt: string | null;
  isLate: boolean; lateMinutes: number; grossWorkSeconds: number; breakSeconds: number; deductedBreakSeconds: number; netWorkSeconds: number;
  flaggedForReview: boolean; flagReason: string | null; hasAdjustments: boolean; createdAt; updatedAt };
type AttendanceDayDetail = AttendanceDay & { sessions: WorkSession[]; events: AttendanceEvent[]; corrections: CorrectionRequest[] };
type AttendanceToday = { state: AttendanceState; serverTime: string; timezone: string; localDate: string;
  shift: { id; name; startLocalTime; endLocalTime; lateGraceMinutes } | null;
  day: AttendanceDay | null;                 // totals include the running session up to serverTime (liveNetWorkSeconds below)
  openSession: WorkSession | null; openBreak: Break | null;
  liveGrossWorkSeconds: number; liveBreakSeconds: number; liveNetWorkSeconds: number;
  allowedActions: ("CHECK_IN" | "CHECK_OUT" | "BREAK_START" | "BREAK_END")[] };
type CorrectionChange =
  | { type: "ADD_SESSION"; startedAt: string; endedAt: string }
  | { type: "EDIT_SESSION"; workSessionId: string; startedAt?: string; endedAt?: string }
  | { type: "VOID_SESSION"; workSessionId: string }
  | { type: "EDIT_BREAK"; breakId: string; startedAt?: string; endedAt?: string };
type CorrectionRequest = { id; employeeId; employee: { id; employeeCode; firstName; lastName }; attendanceDayId: string | null; localWorkDate: string;
  type: CorrectionChange["type"]; requestedChange: CorrectionChange; reason: string; status: "PENDING"|"APPROVED"|"REJECTED"|"CANCELLED";
  requestedBy: { id; fullName }; reviewedBy: { id; fullName } | null; reviewedAt: string | null; reviewNote: string | null; createdAt; updatedAt };
```

| Method | Endpoint | Permission | Body → Response |
|---|---|---|---|
| GET | `/attendance/me/today` | `attendance:self` | → `AttendanceToday` |
| GET | `/attendance/me` | `attendance:self` | `from`, `to` (dates, default last 30 days), paginated → `AttendanceDay[]` |
| GET | `/attendance/me/summary` | `attendance:self` | `from`, `to` → `{ from, to, daysWorked, lateDays, grossWorkSeconds, breakSeconds, netWorkSeconds, scheduledSeconds, days: { localWorkDate, netWorkSeconds, isLate, status }[] }` |
| POST | `/attendance/check-in` | `attendance:self` + Idempotency-Key | `{ clientTime?, siteId?, note? }` → 201 `AttendanceToday` |
| POST | `/attendance/check-out` | same | `{ clientTime?, note? }` → 200 `AttendanceToday` |
| POST | `/attendance/breaks/start` | same | `{ breakType?: "MEAL"|"REST"|"OTHER" (default REST), clientTime? }` → 201 `AttendanceToday` |
| POST | `/attendance/breaks/end` | same | `{ clientTime? }` → 200 `AttendanceToday` |
| GET | `/attendance` | `attendance:read` (scoped) | filters `from`, `to`, `employeeId`, `departmentId`, `siteId`, `status`, `isLate`, `flagged`, `q`; sort `localWorkDate`, `netWorkSeconds` → `AttendanceDay[]` |
| GET | `/attendance/:attendanceId` | `attendance:read` (scoped) or own day | → `AttendanceDayDetail` |
| POST | `/attendance/adjustments` | `attendance:manage` (scoped) | `{ employeeId, change: CorrectionChange, reason }` → 201 `AttendanceDayDetail` (appends `ADMIN_ADJUSTMENT` event with before/after, audit log) |
| GET | `/attendance/corrections` | `attendance:self` (`scope=mine`, default) or `corrections:review` (`scope=review`) | filters `status`, `employeeId`, `from`, `to` → `CorrectionRequest[]` |
| GET | `/attendance/corrections/:id` | owner or reviewer in scope | → `CorrectionRequest` |
| POST | `/attendance/corrections` | `attendance:self` | `{ localWorkDate, change: CorrectionChange, reason }` → 201 `CorrectionRequest` |
| POST | `/attendance/corrections/:id/approve` | `corrections:review` (scoped, not own) | `{ note? }` → `CorrectionRequest` (applies change, appends adjustment event) |
| POST | `/attendance/corrections/:id/reject` | `corrections:review` (scoped, not own) | `{ note }` (required) → `CorrectionRequest` |
| POST | `/attendance/corrections/:id/cancel` | owner, while PENDING | → `CorrectionRequest` |

Correction rules: times must not be in the future; `endedAt > startedAt`; a session may not overlap another non-voided session of the same employee; a session longer than 24 h is rejected; reason 5–500 chars. Applying a change recalculates the affected attendance day(s); approved events are never deleted.

## 7. Dashboard and reports

```ts
type DashboardSummary = { date: string; timezone: string; generatedAt: string;
  attendance: { scheduled: number; present: number; absent: number; late: number; onBreak: number; working: number; completed: number; activeEmployees: number } | null,  // null without attendance:read
  cameras: { total: number; online: number; offline: number; error: number; disabled: number; pending: number } | null,                          // null without cameras:read
  trend: { date: string; present: number; late: number; absent: number }[] | null,        // last 14 days
  exceptions: { attendanceDayId: string | null; employeeId: string; employeeName: string; type: "LATE" | "ABSENT" | "FLAGGED" | "MISSING_CHECK_OUT"; detail: string }[] | null,  // max 20
  pendingCorrections: number | null,                                                     // null without corrections:review
  recentActivity: { id; action; entityType; entityId: string | null; actorName: string | null; createdAt }[] | null };  // null without audit:read; max 10
```

Absent = active employee scheduled to work on that local date (assignment + `workDays`) with no attendance day, counted only after the shift start + grace has passed.

| Method | Endpoint | Permission | Notes |
|---|---|---|---|
| GET | `/dashboard/summary` | `dashboard:view` | `date?` (default today in org timezone) → `DashboardSummary` |
| GET | `/reports/attendance` | `reports:view` (scoped) | `from`, `to` (required, max 92 days), `employeeId?`, `departmentId?`, `siteId?`, `status?` (`PRESENT`/`LATE`/`ABSENT`); paginated → rows `{ localWorkDate, employeeId, employeeCode, employeeName, departmentName, shiftName, status: "PRESENT"|"LATE"|"ABSENT"|"IN_PROGRESS", firstCheckInAt, lastCheckOutAt, lateMinutes, grossWorkSeconds, breakSeconds, netWorkSeconds, hasAdjustments }` + `meta.summary: { present, late, absent, totalNetWorkSeconds }` |
| GET | `/reports/working-hours` | `reports:view` (scoped) | same filters; paginated → rows `{ employeeId, employeeCode, employeeName, departmentName, daysScheduled, daysWorked, daysAbsent, lateDays, grossWorkSeconds, breakSeconds, netWorkSeconds, scheduledSeconds, overtimeSeconds, averageNetSecondsPerDay }` |
| GET | `/reports/camera-health` | `reports:view` + `cameras:read` | `from`, `to`, `siteId?`; → rows `{ cameraId, cameraName, siteName, status, checks, onlineChecks, offlineChecks, errorChecks, uptimePercent, lastHealthCheckAt, lastOnlineAt }` |
| POST | `/reports/exports` | `reports:export` | `{ report: "attendance" | "working-hours" | "camera-health", filters: {…same as GET…} }` → `200 text/csv` attachment (UTF-8 with BOM, formula-injection-safe cells). > 50 000 rows → `422`. Audited. |
| GET | `/audit-logs` | `audit:read` | filters `from`, `to`, `actorUserId`, `action`, `entityType`, `entityId`, `q`; sort `createdAt` → `{ id; action; entityType; entityId; actor: { id; fullName; email } | null; metadata; requestId; ipAddress; createdAt }[]` |

Report totals must reconcile with `GET /attendance` for the same filters.

## 8. Cameras and streaming

```ts
type Camera = { id; name; description: string | null; location: string | null; siteId: string; site: { id; name };
  type: "IP_CAMERA" | "NVR_CHANNEL"; provider: "GENERIC_RTSP";
  status: "PENDING" | "CONFIGURING" | "ONLINE" | "OFFLINE" | "ERROR" | "DISABLED";
  lastHealthStatus: "ONLINE" | "OFFLINE" | "ERROR" | null; lastHealthCheckAt: string | null; lastOnlineAt: string | null;
  canViewLive: boolean; canManage: boolean;
  connection?: { host: string; port: number; transport: "TCP" | "UDP"; hasCredentials: boolean };   // only with cameras:manage; never username/password/path/URL
  createdAt; updatedAt };
type CameraHealth = { cameraId; status: Camera["status"]; lastHealthStatus; lastHealthCheckAt; lastOnlineAt;
  recent: { id; status: "ONLINE"|"OFFLINE"|"ERROR"; source: "SCHEDULED"|"MANUAL_TEST"|"GATEWAY"; checkedAt; details: { code: string; message: string; latencyMs?: number } | null }[] };  // last 20
type ConnectionTestResult = { ok: boolean; status: "ONLINE" | "OFFLINE" | "ERROR"; code: "OK" | "UNREACHABLE" | "TIMEOUT" | "AUTH_FAILED" | "STREAM_NOT_FOUND" | "UNSUPPORTED_CODEC" | "TARGET_NOT_ALLOWED" | "GATEWAY_UNAVAILABLE" | "UNKNOWN";
  message: string; latencyMs: number | null; checkedAt: string };
type StreamSession = { sessionId: string; cameraId: string; protocol: "WHEP"; whepUrl: string; token: string; expiresAt: string;
  iceServers: { urls: string[]; username?: string; credential?: string }[] };
```

| Method | Endpoint | Permission | Notes |
|---|---|---|---|
| GET | `/cameras` | `cameras:read` (camera scope) | filters `q`, `status`, `siteId`; sort `name`, `status`, `createdAt` |
| POST | `/cameras` | `cameras:manage` | `{ name, siteId, description?, location?, type?, host, port?, transport?, rtspPath (e.g. "/Streaming/Channels/101"), username?, password? }` → 201 `Camera` (status `PENDING`; gateway path provisioned asynchronously) |
| GET | `/cameras/:cameraId` | `cameras:read` (scope) | |
| PATCH | `/cameras/:cameraId` | `cameras:manage` | any create field + `status: "DISABLED" | "PENDING"` (disable/enable). Omitted `password` keeps the stored secret. |
| DELETE | `/cameras/:cameraId` | `cameras:manage` | soft delete; revokes stream sessions; removes gateway path → 204 |
| POST | `/cameras/:cameraId/test-connection` | `cameras:manage` | rate-limited → `ConnectionTestResult` (never echoes credentials or URLs) |
| GET | `/cameras/:cameraId/health` | `cameras:read` (scope) | → `CameraHealth` |
| GET | `/cameras/:cameraId/assignments` | `cameras:manage` | → `{ userId; fullName; email }[]` |
| PUT | `/cameras/:cameraId/assignments` | `cameras:manage` | `{ userIds: string[] }` (replace set; removed users' sessions are revoked) |
| POST | `/cameras/:cameraId/stream-session` | `cameras:view_live` (scope) | rate-limited → 201 `StreamSession`. Audited (`camera.stream_started`). Camera `DISABLED` → 409; gateway down → 503 |
| DELETE | `/stream-sessions/:sessionId` | owner, or `cameras:manage` | → 204; kicks the viewer at the gateway |

Playback (browser ↔ MediaMTX directly, never through the API): WHEP — `POST {whepUrl}` with `Content-Type: application/sdp`, `Authorization: Bearer {token}` and an SDP offer containing **one recvonly video transceiver and no audio**; the answer is the response body; `DELETE` the returned `Location` (relative to the gateway origin; no `Authorization` needed) to stop. See `docs/STREAMING.md` for the verified reference client.

- The token is opaque (base64url, never contains `:`), single-camera, and expires at `expiresAt` (default 300 s). The gateway validates it against the API on every WHEP POST; the API answers with the expiry time and **the gateway itself closes the viewer at `expiresAt`**. Revocation (explicit delete, camera disabled/deleted, user disabled, role or assignment change) is enforced by the API kicking the viewer at the gateway and emitting `stream.session_revoked`.
- To keep watching, the client requests a new stream session ~30 s before expiry and switches to it make-before-break (start the new peer connection, swap the video when it has frames, then close the old one).
- The gateway answers every denied WHEP POST with the same `401` (expired, revoked, wrong camera, unknown token are indistinguishable by design); the client distinguishes them using `expiresAt` and the `stream.session_revoked` event. Other gateway answers: `400` with "codecs not supported by client" → unsupported codec; `400`/`404` path not configured or source timed out (can take ~10 s) → offline.
- When a viewer is kicked or the camera drops, the browser only sees frames stop and `connectionState` go `disconnected` after ~5–7 s (never `closed`), so the player must also watch for stalled frames.
- Required UI states: loading, live, offline, permission denied, unsupported codec, session expired.
- `iceServers` may be an empty array.
- `test-connection` can take up to ~15 s (gateway dial timeout is 10 s); clients must allow a 20 s timeout for that call. Supported video codecs for the first release are H.264 and VP8; anything else (including H.265, which only some browsers decode) is reported as `UNSUPPORTED_CODEC`. A camera that also sends an audio track is reported in `message` as a warning.

Input validation: `host` is a hostname or IP literal (no scheme, credentials, path or whitespace); `port` 1–65535; `rtspPath` starts with `/`, max 512 chars, no whitespace/control characters; `username`/`password` max 128 chars. The API builds and percent-encodes the RTSP URL itself; the URL is never logged or returned.

Target validation (SSRF): `host` must resolve only to addresses inside `CAMERA_ALLOWED_CIDRS` (server config); loopback, link-local, metadata and unlisted ranges are rejected with `422` / `TARGET_NOT_ALLOWED`. Resolution is re-checked whenever the gateway path is (re)provisioned.

Clarifications from the real-gateway verification:
- `PATCH /cameras/:cameraId`: when `host` changes on a camera with stored credentials, `username` and `password` are required in the same request (a value or `null`); otherwise `422 UNPROCESSABLE` with `details` paths `username`, `password`. A stored login is never sent to a new host.
- A `PATCH` carrying any of `host`, `port`, `transport`, `rtspPath`, `username`, `password` counts against the connection-test limit (10/min per user, shared with `test-connection`) → `429 RATE_LIMITED`.
- `Camera.canViewLive` is `false` while the camera is `DISABLED`.
- `stream.session_revoked.reason` includes `signed_out`: sign-out, password change and refresh-token re-use end that login session's stream sessions.
- Production configuration: `CAMERA_ALLOWED_CIDRS` may not contain a `/0` entry; `MEDIAMTX_WEBRTC_PUBLIC_URL` must be https unless it is a loopback address; `TRUST_PROXY` must be set explicitly.

Audio: the web client never requests audio, and cameras must have audio disabled at the device (the pinned gateway version cannot strip audio per path). Nothing is recorded.

Internal (not under `/api/v1`, not reachable through the public reverse proxy): `POST /internal/mediamtx/auth` — called by the gateway with HTTP Basic `mediamtx:<MEDIAMTX_AUTH_SHARED_SECRET>`; no cookies/CSRF. Body is the MediaMTX auth payload (`ip, user, password, token, action, path, protocol, id, query`). Answers `200 { "expireAt": "<RFC 3339>" }` to allow a `read` over `webrtc` for a valid, unexpired, unrevoked token on exactly that path, `200` for the API's own Control-API calls, and `401` with an empty body for everything else.

`POST /mobile-devices/register` is **deferred** (not part of the first release).

## 9. Realtime (Socket.IO)

- Endpoint: same origin as the API, path `/socket.io`, `withCredentials: true` (authenticated with the `cctv_at` cookie; unauthenticated connections are rejected with `connect_error` message `UNAUTHENTICATED`).
- The **server** places each socket in rooms according to its permissions and scope at connect time; clients cannot subscribe to arbitrary rooms. Sockets are disconnected when the session is revoked.
- Events are invalidation hints with minimal metadata — clients refetch through REST:

| Event | Payload | Delivered to |
|---|---|---|
| `attendance.updated` | `{ attendanceDayId, employeeId, localWorkDate, state }` | the employee's own user, users whose `attendance:read` scope includes the employee |
| `correction.updated` | `{ correctionRequestId, employeeId, status }` | requester, reviewers in scope |
| `camera.status_changed` | `{ cameraId, status }` | users whose `cameras:read` scope includes the camera |
| `camera.health_changed` | `{ cameraId, lastHealthStatus, checkedAt }` | same |
| `stream.session_revoked` | `{ sessionId, cameraId, reason }` | the session's user |

No credentials, RTSP URLs, video or personal data beyond the above are ever sent.

## 9a. Clarifications added during implementation (no response shape changed)

- **Privilege ceiling** (`403 FORBIDDEN`): a caller can only grant, revoke or put into a role permissions they themselves hold organization-wide **at a data scope at least as wide** (ORGANIZATION > TEAM > SELF; the scope comparison applies to `employees:*`, `attendance:read`, `attendance:manage`, `corrections:review`, `reports:*`), and can only manage users whose permissions are within their own. A role beyond the caller's ceiling cannot be changed in any field or deleted. (Otherwise an ADMIN could grant itself SUPER_ADMIN.)
- `Role.isPrivileged` is always `true` for a role holding any `*:manage` permission, whatever was sent; MFA enforcement follows the effective value.
- A caller cannot change the employee link of their own login: `PATCH /users/:self { employeeId }` and `PATCH /employees/:id { userId }` involving the caller's own login → `403 FORBIDDEN` (another administrator must do it).
- TEAM scope of a caller whose own employee record is `TERMINATED` shrinks to that record only.
- A caller cannot appoint their own employee record as a department's manager (`POST /departments`, `PATCH /departments/:departmentId`) when that would widen their own TEAM scope → `403 FORBIDDEN`. Callers who already hold their TEAM-scoped data permissions organization-wide are unaffected.
- `details[].message` is human-readable text for developers and logs; its exact wording is not part of the contract (it changed with the validation library upgrade, e.g. a missing field reads `Invalid input: expected string, received undefined`). Clients must key on `code` and `details[].path` — the one fixed text is `Must be unique`.
- Format rules tightened by the validation library upgrade: UUIDs must be RFC-valid (version and variant bits), ISO timestamps need seconds and either `Z` or a `±hh:mm` offset, numbers must be finite.
- Refresh tokens: re-use of **any** superseded refresh token (beyond a 10 s grace for the immediately preceding one) → `401 SESSION_REVOKED` and the session is revoked. A TOTP code and an `mfaToken` are each accepted once at login. Unknown e-mail addresses are counted and locked exactly like real accounts (no account enumeration).
- Dates and timestamps must lie in `1900-01-01 … 2999-12-31`, otherwise `400 VALIDATION_ERROR`.
- `sort` exists only on sites, users, roles, departments, employees, shifts, attendance, cameras and audit-logs. Unknown **query** parameters are ignored (bodies stay strict).
- `GET /permissions` and `GET /employees/:employeeId/shift-assignments` return `{ data: [...] }` without `meta`.
- Adjustments/corrections: `endedAt <= startedAt` with both values in the body → `400`; against a stored value → `422`. Cancelling someone else's correction → `403`.
- Reports: `status=PRESENT` also returns `IN_PROGRESS` rows; `status` is ignored by `/reports/working-hours`; `meta.summary.present` includes late days. Nullable report fields: `departmentName`, `shiftName`, `firstCheckInAt`, `lastCheckOutAt`; camera-health `uptimePercent`, `lastHealthCheckAt`, `lastOnlineAt` (null when there were no checks).
- Audit log rows: `entityId`, `requestId`, `ipAddress` are nullable; `metadata` is an object or `null`.
- `GET /attendance/me`, `GET /attendance/corrections` and the reports have no `sort` (fixed order, newest first). `POST /reports/exports` is a body, so unknown filter keys there are a `400`.
- A uniqueness `409 CONFLICT` carries the explanation in `message`; `details[].message` is `Must be unique`.
- `/audit-logs`: `action`, `entityType`, `entityId` match exactly; `q` is a case-insensitive "contains" over action, entity type, entity id, request id, actor name and actor e-mail.
- Editing a role's permissions applies to its holders' next request and does not revoke their sessions (changing a **user's** grants does).
- Self-service endpoints answer `403` (`/employees/me`: `404`) when the account has no employee record.
- Employee `email` is not unique (it is contact data; the login e-mail on the user is).
- `correction.updated` reaches the requester, organization-wide reviewers (organization room), site reviewers (site room) and TEAM reviewers individually — never a reviewer who could not open the correction.
- `reset-password` / `reset-mfa` on yourself → `409 CONFLICT` (use the account security flow).
- IDs inside a request body (role, site, employee, department, shift, user…) that are unknown or belong to another tenant → `422 UNPROCESSABLE` with `details[].path`. IDs in the URL path → `404`.
- Wrong current password or TOTP code on `change-password` / `mfa/enable` / `mfa/disable` → `401 INVALID_CREDENTIALS` (the session stays valid; do not redirect to login for this code). Wrong MFA codes at login count toward lockout.
- Disabled user: login → `401 INVALID_CREDENTIALS`; an existing session → `401 SESSION_REVOKED`. Suspended organization: login → `403 FORBIDDEN`.
- Request bodies are strict: unknown properties, malformed or oversized JSON → `400 VALIDATION_ERROR`.
- `GET /sites` for a site-limited caller returns only their sites.
- Date filters (`from`/`to`) accept `YYYY-MM-DD` (interpreted in the organization timezone, inclusive) or an ISO datetime.
- Sessions slide for 7 days of inactivity with a 30-day absolute cap.
- Socket.IO `connect_error` message can be `UNAUTHENTICATED`, `SESSION_REVOKED`, `PASSWORD_CHANGE_REQUIRED` or `MFA_ENROLLMENT_REQUIRED`.
- `/health/ready`: `redis` may be `"error"` (still 200); the 503 body is `{ status: "unavailable", checks }`.
- **Reference-data pickers** (read-only list/detail access beyond the primary permission): `GET /sites` — `sites:read`, `employees:read`, `cameras:read` or `users:read`; `GET /departments` — `departments:read` or `employees:read`; `GET /shifts` — `shifts:read` or `employees:read`; `GET /roles` — `roles:read` or `users:read`.
- `PATCH /departments/:departmentId` body: `{ name?, description?, siteId?, managerEmployeeId?, status? }` — `status: "ACTIVE"` restores an archived department. `PATCH /shifts/:shiftId` likewise accepts `status`.
- Nullable fields are cleared by sending `null` in a PATCH (e.g. `description: null`, `departmentId: null`).
- `details[].path` is dot-separated for nested fields and array items (`settings.auditRetentionDays`, `roles.0.roleId`).
- `DashboardSummary.trend` and `.exceptions` are `null` without `attendance:read`.

## 10. Health

- `GET /health/live` → `200 { status: "ok" }`
- `GET /health/ready` → `200 { status: "ok", checks: { database: "ok", redis: "ok" | "disabled", streaming: "ok" | "degraded" | "disabled" } }` or `503` when the database is down. Streaming being down never fails readiness.
