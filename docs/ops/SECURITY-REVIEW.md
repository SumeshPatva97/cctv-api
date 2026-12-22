# Security review — CCTV CRM (API and admin panel)

|                |                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Review closed  | 2026-12-22                                                                                                                  |
| Reviewed code  | `cctv-api` `develop` at `d78d41c` (application source unchanged since `8dca924`); `cctv-admin-panel` `develop` at `7bdac42` |
| Requirements   | `cctv-crm-project-plan/docs/08-SECURITY-PRIVACY.md`, `cctv-api/docs/API-CONTRACT.md`                                        |
| Kind of review | Source review plus automated tests against a local PostgreSQL. **Not** a penetration test.                                  |

## 1. Verdict

**Open Critical findings: 0. Open High findings: 0.**

Open findings: 3, all Low (D-01, D-02, D-03). All 22 findings of the earlier passes (A-01 … A-11,
B-01 … B-04, C-01 … C-07) were re-verified against the source and are FIXED; none was accepted as
a risk.

D-04 (Medium), found in the gap check of this pass, was fixed afterwards in `40969cd` and its test now
runs as an ordinary regression test. That fix was made after this review was written and has not
been re-reviewed by the reviewer.

This verdict covers what section 3 lists as tested. The release gate of document 08 §6 also asks
for things this review does not provide: a reviewed threat model, privacy notice and employee
policy, a verified backup restore, a retention policy, a dependency audit (tracked separately as
SEC-01) and a scan of the production image.

## 2. Scope and method

In scope: the Express API (`src/`), its Prisma schema, the seed, the MediaMTX gateway integration
and the React admin panel (`src/`, build configuration).

Method:

1. **Inventory.** Every `finding(...)` test in both repositories was listed: 22 tests for 21
   finding ids in the API (A-04 has two tests) and 1 test, for C-06, in the web application.
2. **Re-run.** `tests/security` was run with `SECURITY_FINDINGS=1` before any edit: 12 files,
   149 tests, all passed.
3. **Fix verification.** For every finding the fix commit and the current source were read, to
   decide whether the cause is removed or only the test satisfied. Section 6 records the reasoning.
4. **Promotion.** The test of every fixed finding now runs unconditionally (`it`), keeps its id in
   the title, and sits in a `fixed findings (regression)` block or in the control block it was
   written in. No assertion was changed. The `SECURITY_FINDINGS` switch remains only in the four
   files that hold an open finding.
5. **Gap check.** A time-boxed read (about half an hour) of the areas in section 7. It produced
   D-01 … D-04, each with an opt-in test that fails today.

Convention in `tests/security/`: `it(...)` is a control that must keep passing; `finding(...)` is
the secure behaviour of an OPEN finding, skipped unless `SECURITY_FINDINGS=1`.

## 3. What was and was not tested

Tested (automated, local, PostgreSQL on `localhost:5433`, database `cctv_crm_ops_test`, in-process
application via supertest, a fake media gateway):

- everything in `tests/security/` (12 files) and the supporting unit and integration tests named
  in section 7;
- the web application's static source guards and return-target tests (`vitest`, jsdom).

Reviewed by reading only (no execution): `deploy/nginx/**`, `docker/mediamtx/*.yml`,
`.github/workflows/ci.yml`, the web build configuration, and an existing web `dist/` produced by
another engineer on 2026-12-22 (searched for mock code; none found).

**Not tested:**

- No penetration test against a deployed environment; nothing was attacked over a network.
- No TLS, certificate, HSTS-preload or reverse-proxy test. The nginx allowlist that keeps
  `/internal/` off the public host was read, not exercised.
- No Docker image build or image scan locally (Docker is not installed on the review machine);
  the trivy, gitleaks and CodeQL jobs exist in CI and were not run or assessed here.
- No real camera hardware and no real MediaMTX in this pass: gateway behaviour is the fake
  gateway of `tests/helpers/streaming.ts`. (`tests/streaming/real-gateway.e2e.ts` exists and was
  not run by this review.)
- No Redis: every test ran with the in-memory fallbacks (see section 9.1).
- No multi-instance deployment, no load or denial-of-service testing, no timing measurements.
- No dependency audit (SEC-01, handled separately).
- No browser-based test of the web application (no XSS fuzzing, no CSP evaluation in a browser).
- No review of the privacy/legal items of document 08 §3 and §6.

## 4. Severity scale

The earlier passes did not record severities; they were assigned in this pass with one rule set.

| Severity | Meaning                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Critical | Compromise without an account, or across tenants.                                                                                                                        |
| High     | Exploitable by an outsider holding a stolen artefact or by a user without an administrative permission of the affected kind; or discloses credentials of another system. |
| Medium   | Needs an administrative permission (`*:manage`) or a non-default configuration, or weakens a required control (MFA, lockout, revocation, transport).                     |
| Low      | Hardening, limited information leak, robustness.                                                                                                                         |

## 5. Findings

Fix commits are in `cctv-api` unless marked (web). Test paths are relative to the repository of
the finding.

| Id   | Severity | Description                                                                                                                            | Status | Fix commit                  | Test file — title                                                                                                                                               |
| ---- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01 | High     | A refresh token superseded two or more rotations ago was merely "unknown", so a thief who rotated twice kept the session.              | FIXED  | `c1fb6a2`                   | `tests/security/kernel-auth.test.ts` — "A-01 a refresh token two rotations old is treated as theft and revokes the session"                                     |
| A-02 | Medium   | The production bootstrap created the organization with MFA enforcement off, leaving the first super admin password-only.               | FIXED  | `404178d`                   | `tests/security/kernel-auth.test.ts` — "A-02 the production bootstrap enforces MFA for privileged roles"                                                        |
| A-03 | Low      | Repeated failed logins answered 423 only for registered addresses, revealing which e-mails have an account.                            | FIXED  | `c1fb6a2`                   | `tests/security/kernel-auth.test.ts` — "A-03 login answers identically for unknown and existing e-mails after repeated failures"                                |
| A-04 | Medium   | A TOTP code and an MFA challenge token could be used more than once inside their validity window.                                      | FIXED  | `c1fb6a2`                   | `tests/security/kernel-auth.test.ts` — "A-04 a TOTP code is accepted only once (no replay inside its validity window)", "A-04 an mfaToken is single-use"        |
| A-05 | Medium   | The privilege ceiling compared permission keys only, so a TEAM-scoped `users:manage` holder could grant themselves ORGANIZATION scope. | FIXED  | `2c4c9e8`                   | `tests/security/kernel-privilege.test.ts` — "A-05 users:manage cannot be used to widen the own data scope (TEAM → ORGANIZATION)"                                |
| A-06 | Medium   | `PATCH /roles/:id` skipped the ceiling when `permissions` was absent, allowing scope and flag changes on roles beyond the caller.      | FIXED  | `2c4c9e8`                   | `tests/security/kernel-privilege.test.ts` — "A-06 roles:manage cannot change scope or flags of a role that exceeds the own permissions"                         |
| A-07 | Medium   | MFA enforcement followed the author-chosen `isPrivileged` flag, so an administrative role without the flag escaped it.                 | FIXED  | `2c4c9e8`                   | `tests/security/kernel-privilege.test.ts` — "A-07 MFA enforcement follows the permissions of a role, not an author-chosen flag"                                 |
| A-08 | Medium   | `users:manage` alone let a caller link their own login to another person's employee record and act as that employee.                   | FIXED  | `2c4c9e8`                   | `tests/security/kernel-privilege.test.ts` — "A-08 users:manage alone cannot attach the own login to somebody else’s employee record"                            |
| A-09 | Medium   | Production booted with `TRUST_PROXY` undecided: one shared per-IP rate-limit bucket and the proxy address in audit rows.               | FIXED  | `b950869`                   | `tests/security/kernel-config.test.ts` — "A-09 production refuses to boot when TRUST_PROXY was never decided"                                                   |
| A-10 | Medium   | Parallel wrong passwords were all evaluated before the fifth failure locked the account.                                               | FIXED  | `c1fb6a2`                   | `tests/security/kernel-auth.test.ts` — "A-10 simultaneous wrong passwords cannot out-run the lockout"                                                           |
| A-11 | Low      | Production accepted typed (low-entropy) encryption keys and a plain-http public stream URL.                                            | FIXED  | `8c3d014` (tests `404178d`) | `tests/security/kernel-config.test.ts` — "A-11 production rejects low-entropy encryption keys and plain-http public stream URLs"                                |
| B-01 | Medium   | An administrator could adjust their own attendance after unlinking their login from their employee record.                             | FIXED  | `2c4c9e8`                   | `tests/security/workforce-attendance-integrity.test.ts` — "B-01 an administrator cannot adjust their own attendance by unlinking their login first"             |
| B-02 | Medium   | TEAM-scoped reviewers joined the organization-wide corrections room and received hints about requests outside their team.              | FIXED  | `2c4c9e8`                   | `tests/security/workforce-attendance-integrity.test.ts` — "B-02 a TEAM-scoped reviewer does not join the organization-wide corrections room"                    |
| B-03 | Low      | Dates in year 0000/0001 passed validation and failed later as a 500.                                                                   | FIXED  | `d5f0890`                   | `tests/security/workforce-reports-export.test.ts` — "B-03 an out-of-range calendar date is a validation error (400), never a server error"                      |
| B-04 | Medium   | A manager whose employee record was terminated kept reading and reviewing the team through a login that was still active.              | FIXED  | `2c4c9e8`                   | `tests/security/workforce-tenant-scope.test.ts` — "B-04 a manager whose employee record is TERMINATED loses access to the team"                                 |
| C-01 | High     | Changing only `host` made the gateway present the stored camera login to an address chosen by someone who could not read it.           | FIXED  | `83b9764`                   | `tests/security/camera-credential-replay.test.ts` — "C-01 changing only `host` must not replay the stored camera credentials to the new address"                |
| C-02 | Medium   | Stream sessions kept authorizing a viewer after the login session that requested them had signed out.                                  | FIXED  | `f29ff66`                   | `tests/security/streaming-hook-and-sessions.test.ts` — "C-02 signing out ends the stream sessions issued in that login session"                                 |
| C-03 | Medium   | Production accepted a catch-all `CAMERA_ALLOWED_CIDRS` (`0.0.0.0/0`, `::/0`).                                                          | FIXED  | `8c3d014`                   | `tests/security/camera-ssrf-policy.test.ts` — "C-03 production refuses a catch-all CAMERA_ALLOWED_CIDRS (0.0.0.0/0, ::/0)"                                      |
| C-04 | Medium   | Production accepted a plain-http `MEDIAMTX_WEBRTC_PUBLIC_URL`, the address browsers send the stream token to.                          | FIXED  | `8c3d014`, `e95a47b`        | `tests/security/camera-ssrf-policy.test.ts` — "C-04 production refuses a plain-http MEDIAMTX_WEBRTC_PUBLIC_URL while streaming is enabled"                      |
| C-05 | Low      | NAT64, 6to4 and IPv4-compatible IPv6 targets were not judged by the IPv4 address they deliver to.                                      | FIXED  | `585c289`                   | `tests/security/camera-ssrf-policy.test.ts` — "C-05 IPv6 forms that embed an IPv4 address are judged by the embedded address"                                   |
| C-06 | Medium   | (web) The post-login `returnTo` accepted `/<TAB>/host` and backslash forms that a browser resolves to another origin (open redirect).  | FIXED  | `d599602`, `bb2a5f2` (web)  | `src/state/auth/security-return-to.test.ts` — "C-06 rejects targets that only look like a path until the URL parser strips tab/CR/LF"                           |
| C-07 | Low      | Editing a camera's port probed the new target without the limit that `test-connection` has (port scan of the camera networks).         | FIXED  | `83b9764`                   | `tests/security/camera-credential-replay.test.ts` — "C-07 connection probes triggered by reconfiguring a camera are rate-limited like test-connection"          |
| D-01 | Low      | A registered e-mail is still distinguishable by pausing 15 minutes before the fifth failed login (423 versus 401).                     | OPEN   | —                           | `tests/security/kernel-auth.test.ts` — "D-01 pausing before the fifth failure does not tell a registered e-mail from an unknown one" (opt-in)                   |
| D-02 | Low      | `POST /cameras` triggers the same connection probe as `test-connection` without any rate limit.                                        | OPEN   | —                           | `tests/security/camera-credential-replay.test.ts` — "D-02 registering cameras is rate-limited like test-connection (no unthrottled host:port probing)" (opt-in) |
| D-03 | Low      | The C-03 guard refuses only a prefix length of 0; a catch-all written as two halves (`0.0.0.0/1,128.0.0.0/1`) boots in production.     | OPEN   | —                           | `tests/security/camera-ssrf-policy.test.ts` — "D-03 production refuses a catch-all CAMERA_ALLOWED_CIDRS that is written as two halves" (opt-in)                 |
| D-04 | Medium   | A TEAM-scoped holder of `departments:manage` can appoint themselves manager of any department and so widen their own TEAM scope.       | FIXED  | `40969cd`                   | `tests/security/kernel-privilege.test.ts` — "D-04 departments:manage cannot be used to appoint oneself department manager and widen the own TEAM scope"         |

No finding has the status ACCEPTED.

## 6. Fix verification notes

Each note says why the fix is judged to remove the cause, and what it leaves.

- **A-01** — `src/common/auth/tokens.ts`, `src/modules/auth/auth.service.ts`. A refresh token is
  now `<sessionId>.<nonce>.<mac>`; a token that is neither current nor previous but carries a valid
  MAC for a session that has rotated ends that session (`revokeAfterReuse`). The MAC is required, so
  nobody can revoke a session without holding one of its real tokens. A mismatch on a session that
  never rotated stays a plain 401 (replaced secret).
- **A-02** — `src/seed/seed.ts`: the bootstrap organization is created with
  `enforceMfaForPrivilegedRoles: true`; `requireAuth` then closes every route outside `/auth`
  until TOTP is enrolled. A super admin can switch it off later (a setting, audited).
- **A-03** — `failUnknownAddress` counts failures per address hash and locks for the same period
  with the same codes and `Retry-After`. The direct oracle is closed. A slower one remains: D-01.
- **A-04** — the TOTP time step is burned per user (`consumeLoginCode`, also for a code replayed in
  the next step) and the challenge token's `jti` is consumed once. The markers are short-lived
  state: see 9.1. `mfa/enable` and `mfa/disable` do not burn the code; they need a live session
  (and the password for disable).
- **A-05, A-06** — `src/common/auth/ceiling.ts` is the single implementation for users and roles.
  It requires an organization-wide grant and, for data-scoped permissions, a scope at least as
  wide. Every permission passed to `employeeScopeWhere` in the source is in
  `DATA_SCOPED_PERMISSIONS`. `updateRole` checks the role as it is **and** as it would become,
  whichever fields are sent, and `deleteRole` checks it too.
- **A-07** — `isPrivilegedRole` is the flag **or** any `*:manage` permission; `buildAuthContext`,
  `Me` and the role DTO use it. Read-only roles stay unprivileged by design (AUDITOR, operators).
- **A-08, B-01** — both directions are closed: `PATCH /users/:self { employeeId }` and
  `PATCH /employees/:id { userId }` answer 403 when the caller's own login is linked, re-pointed
  or unlinked. Linking another login to the caller's record answers 409. What remains is inherent
  to user administration: see 9.3.
- **A-09** — `loadConfig` refuses production without an explicit `TRUST_PROXY`. It cannot tell
  whether the chosen value matches the real topology.
- **A-10** — sign-in attempts on one account run one at a time per process
  (`ephemeral.serialized`), and the failure counter is an atomic database increment. With several
  instances the overshoot is bounded by the number of instances.
- **A-11** — keys that are printable text or have fewer than 16 distinct bytes are refused in
  production; the stream URL part is C-04.
- **B-02** — `roomsForPrincipal` gives the corrections room only to ORGANIZATION-scope grants (a
  site room for site grants); TEAM reviewers are addressed individually, and terminated managers
  are skipped.
- **B-03** — one set of date schemas bounds the year to 1900–2999; every module's date and
  timestamp input uses them (checked by grep over the schema files).
- **B-04** — a TEAM grant of a caller whose employee record is TERMINATED shrinks to that record.
  INACTIVE records keep their team (a design choice; the finding was about termination).
- **C-01** — a host change on a camera with a stored login needs `username` and `password` in the
  same request (422 otherwise); `null` stores none. Any change of the host string counts. A
  port-only change keeps the login: see 9.4.
- **C-02** — sign-out, a password change on other devices and refresh-token reuse emit
  `signed_out`; the streaming module revokes the stream sessions of that login session and kicks
  the viewers. A stream session whose issuer is unknown to the process is ended too (fails
  closed). See 9.1.
- **C-03** — closes the literal catch-all. D-03 records what it does not catch.
- **C-04** — https is required unless the URL is loopback (`e95a47b`), where nothing crosses a
  network.
- **C-05** — NAT64 (both prefixes), 6to4, Teredo and IPv4-compatible addresses must pass as IPv6
  and as the embedded IPv4. ISATAP and SIIT forms are not decoded; they matter only if an operator
  allowlists an IPv6 range that contains them and a translator exists.
- **C-06** — `safeReturnTo` refuses control characters and backslashes outright and then requires
  the value to resolve to the page's own origin.
- **C-07** — a `PATCH` naming any connection field spends the `test-connection` budget (10 per
  minute per user) before validation. Camera creation was not covered: D-02.

## 7. Gap check

| Area                                  | Result                                                                                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security headers                      | helmet with `default-src 'none'`, `frame-ancestors 'none'`, `no-referrer`, CORP same-site, HSTS when cookies are secure; `x-powered-by` off; `Cache-Control: no-store` on `/api/v1`. Web headers come from the web container and nginx (read only). |
| CORS / Origin allowlist               | Exact origins from `APP_ORIGIN` only; wildcards and paths rejected at boot; https required in production; the same list guards Socket.IO handshakes.                                                                                                |
| Cookie flags                          | Access and refresh cookies HttpOnly, SameSite=Lax, Secure in production (boot fails otherwise); refresh cookie limited to `/api/v1/auth`; CSRF cookie readable by design.                                                                           |
| CSRF                                  | One router-level guard for every POST/PUT/PATCH/DELETE under `/api/v1` (origin allowlist plus signed double submit). The only mutating route outside it is the gateway hook, which uses no cookies.                                                 |
| Rate limits                           | Login and MFA verify per IP; password/TOTP re-checks, exports, camera test, camera reconfiguration and stream-session issuance per user. Gap: camera creation (D-02).                                                                               |
| Tenant isolation                      | Every lookup by id in the modules is filtered by `organizationId` or by a scope filter pinned to it; unscoped `where: { id }` occurs only after such a load or in authentication. No new finding.                                                   |
| CSV formula injection                 | Cells starting with `= + - @ TAB CR` are prefixed with `'`; RFC 4180 quoting.                                                                                                                                                                       |
| Log redaction                         | Key-based redaction of passwords, tokens, secrets, cookies and authorization headers; access log without bodies and query strings; gateway errors carry fixed texts; the RTSP URL is built in one place and never logged. See 9.6.                  |
| Error responses                       | Unknown errors become an opaque `INTERNAL_ERROR` with a request id; no stack, SQL or internal address.                                                                                                                                              |
| Socket.IO rooms                       | Assigned by the server from the principal at connect; the password-change and MFA gates apply; sockets are dropped on revocation and re-validated every 30 s.                                                                                       |
| MediaMTX auth hook                    | Mounted at `/internal/mediamtx/auth`, outside `/api/v1`; HTTP Basic with a constant-time comparison; empty 401 for everything not explicitly allowed. The nginx API host routes an allowlist that does not contain `/internal/` (read only).        |
| SSRF allowlist                        | See C-03, C-05, D-03. The resolved IP literal, never the hostname, goes to the gateway; the policy is re-run on every provision.                                                                                                                    |
| Encryption of camera secrets          | AES-256-GCM, random 96-bit IV, AAD bound to the camera id, versioned keys; the same box protects TOTP secrets.                                                                                                                                      |
| Web: tokens in storage                | None: no `localStorage`, `sessionStorage`, `indexedDB` or `document.cookie` in shipped source.                                                                                                                                                      |
| Web: HTML sinks                       | None: no `dangerouslySetInnerHTML`, `innerHTML`, `eval` or similar in shipped source.                                                                                                                                                               |
| Web: mocks in production              | Mock code is imported only behind the compile-time `import.meta.env.DEV`; the build plugin removes `mockServiceWorker.js`; the existing `dist/` contains no mock code.                                                                              |
| Web: return URL                       | See C-06.                                                                                                                                                                                                                                           |
| Recording, covert capture, biometrics | Not implemented. MediaMTX configs have `record: false` and `playback: false`; the hook refuses `publish` and `playback`; no `getUserMedia`, `MediaRecorder` or `getDisplayMedia` in the web source; no face or biometric code in either repository. |

### Open findings from the gap check

**D-01 (Low) — slow enumeration of registered e-mails.**
`users.failed_login_count` never expires, while the counter for an address without an account
expires 15 minutes after its last failure (`src/common/auth/ephemeral.ts`, used by
`failUnknownAddress`). Reproduction: four wrong passwords for an address, wait longer than
`LOCKOUT_SECONDS`, one more wrong password — a registered address answers 423, an unknown one 401.
The opt-in test fails with `expected [401, 401, 401, 401, 423] to deeply equal [401, 401, 401, 401, 401]`.
Cost to an attacker: five requests and a 15-minute pause per address, within the per-IP login
limit; the real account is locked for 15 minutes as a side effect. Recommendation: make both
counters follow one rule — for example let the failure count of a real account expire 15 minutes
after the last failure too (a `last_failed_login_at` column).

**D-02 (Low) — camera creation is an unthrottled probe.**
`POST /api/v1/cameras` schedules provisioning with a health check, which makes the gateway
connect to the requested `host:port`; `GET /cameras/:id/health` then tells UNREACHABLE, TIMEOUT,
AUTH_FAILED or STREAM_NOT_FOUND apart. The limiter added for C-07 covers `PATCH` and
`test-connection` only (`src/modules/cameras/cameras.routes.ts`). Reproduction: thirty `POST`
requests with different ports within one minute — the opt-in test reports
`{ probes: 30, limited: false }`. Limits to the impact: `cameras:manage` is required, targets must
pass `CAMERA_ALLOWED_CIDRS`, and every request leaves a `camera.created` audit row. Recommendation:
put `cameraTestRateLimiter()` on `POST /cameras` as well.

**D-03 (Low) — the catch-all guard checks one spelling.**
`src/config/env.ts` refuses an entry ending in `/0`. `CAMERA_ALLOWED_CIDRS=0.0.0.0/1,128.0.0.0/1`
admits the same addresses and boots in production (the loopback, link-local and metadata rules of
the target policy still apply). This is an operator-controlled value, so it is a weak guardrail
rather than an attack path. Recommendation: refuse prefixes shorter than a chosen minimum (for
example IPv4 shorter than /8 and IPv6 shorter than /16), or require an explicit override variable
for anything public.

**D-04 (Medium) — self-appointment as department manager widens TEAM scope.**
_Status: FIXED in `40969cd` after this review — a caller may appoint their own employee record only when every data permission they hold at TEAM scope is also held through an organization-wide ORGANIZATION-scope grant; otherwise `403`. The description below is the state the review found._
TEAM scope includes "employees in departments whose `managerEmployeeId` is the caller's employee"
(contract §3). `PATCH /api/v1/departments/:id { managerEmployeeId }` and `POST /departments` need
`departments:manage` held organization-wide and accept any employee of the organization, including
the caller's own record (`src/modules/departments/departments.service.ts`). A caller whose data
permissions are TEAM-scoped — a custom role, or MANAGER plus a second role that carries
`departments:manage` — can therefore make every department's members part of their team and then
use `employees:read`, `attendance:read`, `attendance:manage` or `corrections:review` on them.
Reproduction (opt-in test): the caller gets 404 for an employee of a department, appoints their
own employee record as its manager (200), and then gets 200 for the same employee; the test fails
with `{ appoint: 200, strangerVisible: true }`. Limits to the impact: no shipped system role
combines TEAM scope with `departments:manage`; employees without a department are not reached;
each step leaves a `department.updated` audit row with the new `managerEmployeeId`; and appointing
managers is what the permission is for — the gap is that the caller may appoint themselves.
Recommendation: apply the rule of A-08 — nobody makes their own employee record the manager of a
department (403; another administrator does it) — and consider the same for
`PATCH /employees/:id { managerId }` pointing at the caller.

## 8. Controls verified

"Run" means executed in this review on 2026-12-22; all of them passed.

| Control                                                                                               | Test file                                                                                                                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Every route is authenticated and permission-gated or a documented exception; gates; CSRF on mutations | `tests/security/route-authorization.test.ts` (run)                                                                             |
| No secret material in identity responses; token audience separation; per-IP login limit; lockout      | `tests/security/kernel-auth.test.ts` (run)                                                                                     |
| Refresh reuse, single-use second factor, uniform lockout, serialized sign-in                          | `tests/security/kernel-auth.test.ts`, `tests/integration/auth.hardening.test.ts`, `tests/unit/ephemeral.test.ts` (run)         |
| Production configuration: origins, proxy trust, secrets, keys, streaming URLs, camera allowlist       | `tests/security/kernel-config.test.ts`, `tests/unit/config.test.ts`, `tests/unit/streaming-config.test.ts` (run)               |
| Mass assignment: every request-body schema is strict at every depth                                   | `tests/security/kernel-privilege.test.ts`, `tests/security/workforce-tenant-scope.test.ts` (run)                               |
| Privilege ceiling, effective privileged roles, employee-link rule, offboarding                        | `tests/security/kernel-privilege.test.ts`, `tests/integration/privilege-hardening.test.ts`, `tests/unit/ceiling.test.ts` (run) |
| Tenant isolation and data scope (TEAM, site-limited, SELF) in every workforce module                  | `tests/security/workforce-tenant-scope.test.ts`, `tests/integration/tenant-isolation.test.ts` (run)                            |
| Attendance integrity: server clock, idempotency, segregation of duties, append-only history           | `tests/security/workforce-attendance-integrity.test.ts` (run)                                                                  |
| Realtime rooms stay inside the data scope; sockets follow revocation                                  | `tests/security/workforce-attendance-integrity.test.ts`, `tests/integration/realtime.test.ts` (run)                            |
| CSV formula neutralization; export authorization, limits, rate limit, audit; dashboard scoping        | `tests/security/workforce-reports-export.test.ts` (run)                                                                        |
| Raw SQL is always parameterized                                                                       | `tests/security/sql-raw-usage.test.ts` (run)                                                                                   |
| Encryption key rotation; signing-secret rotation behaviour                                            | `tests/security/key-rotation.test.ts` (run)                                                                                    |
| Camera credentials are write-only and sent only to the camera they were entered for                   | `tests/security/camera-credential-replay.test.ts` (run)                                                                        |
| SSRF target policy, DNS rebinding, RTSP URL builder                                                   | `tests/security/camera-ssrf-policy.test.ts`, `tests/unit/streaming-target-policy.test.ts` (run)                                |
| Gateway hook secret; stream tokens (opaque, hashed, path- and session-bound); revocation              | `tests/security/streaming-hook-and-sessions.test.ts` (run)                                                                     |
| CSRF origin check and double submit; security headers; CORS allowlist                                 | `tests/integration/auth.csrf.test.ts`, `tests/integration/app-shell.test.ts` (run)                                             |
| Log redaction paths                                                                                   | `tests/unit/kernel.test.ts` (run)                                                                                              |
| Web: no HTML sinks, no web storage, no script-built navigation, mocks only behind DEV, credentials    | `cctv-admin-panel/src/security-static.test.ts` (run)                                                                           |
| Web: post-login return target                                                                         | `cctv-admin-panel/src/state/auth/security-return-to.test.ts` (run)                                                             |

## 9. Residual risks and recommendations

### 9.1 Security state that lives in process memory

Unless `REDIS_URL` is configured, the following is kept per API instance and lost on restart:

- single-use markers for TOTP codes and MFA challenge tokens (a code used just before a restart
  can be replayed for the rest of its window, at most about 90 seconds, by someone who also has
  the password);
- failure counters and locks for sign-in attempts on addresses without an account;
- every rate-limit counter.

The following is per process **even with Redis**:

- the one-at-a-time evaluation of sign-in attempts on an account (overshoot of the lockout is
  bounded by the number of instances);
- the link between a stream session and the login session that asked for it. It fails closed: after
  a restart, or on another instance, any sign-out of the user ends all of that user's stream
  sessions;
- `userAccessEvents` and the Socket.IO hub (single instance; several replicas need the Socket.IO
  Redis adapter, and until then rely on the 30-second session sweep and the stream-session sweep).

Also: the in-memory store is capped at 50,000 entries and evicts the oldest first; when Redis is
configured but unreachable, the rate limiter fails open and the single-use state falls back to
memory. **Recommendation:** run production with Redis, treat a Redis outage as a security-relevant
alert, and do not run more than one API instance without it.

### 9.2 Account lockout as a denial of service

Five wrong passwords lock an account for 15 minutes (contract §2). Anyone who knows an address can
keep that account locked. The per-IP limit slows this down but does not prevent it from several
addresses.

### 9.3 Inherent power of `users:manage`

A holder can create a login, link it to an employee record that has none, and act as that employee
with `attendance:self`. This is the purpose of the permission and it is audited (`user.created`,
`user.updated`). Review of these audit rows is an organizational control.

### 9.4 Camera targets

- A port-only change keeps the stored login; it reaches a different device only where several
  devices share one address behind port forwarding.
- A camera registered by hostname follows DNS inside the allowlist; the IP is pinned per provision
  and re-validated every 15 minutes. Prefer IP literals or a trusted internal resolver.
- `CAMERA_ALLOWED_CIDRS` should list camera networks only (see D-03).

### 9.5 Secrets and keys

`AUTH_ACCESS_SECRET` and `AUTH_REFRESH_SECRET` are checked for length (32) and placeholder words,
not for entropy. There is no dual-key rotation for them: replacing the refresh secret signs every
user out (`tests/security/key-rotation.test.ts`). Keys belong in a secrets manager (document 08
§4); this review did not look at where the deployment stores them.

### 9.6 Logs

Redaction is by key name. Free-text messages of unexpected errors are logged with the error object
for 5xx responses; no instance carrying a secret was found, but a library message could carry field
values. Restrict access to application logs accordingly. Failed sign-ins for unknown addresses are
written to the application log only (there is no organization to attribute an audit row to).

### 9.7 Sessions

Sessions slide for 7 days up to 30 days. A `logout` request that carries neither a valid access
cookie nor the current refresh token clears the cookies and answers 401 without revoking anything.
A stream session outlives the plain expiry of its login session by at most its own lifetime
(default 300 seconds).

### 9.8 Outside this review

- Dependency audit: SEC-01.
- Image scan, secret scan and CodeQL: CI jobs, not assessed here.
- TLS, the reverse proxy, the web container's CSP: configuration read, not tested.
- Real cameras and the real gateway: not exercised in this pass.
- Privacy notice, employee policy, retention and deletion schedules, threat-model sign-off, backup
  restore: document 08 §6.

## 10. Re-running

```sh
# cctv-api — controls and regression tests of fixed findings (open findings are skipped)
TEST_DATABASE_URL=postgresql://app:app@localhost:5433/<your test database> npx vitest run tests/security

# cctv-api — including the open findings (D-01 … D-03 fail until they are fixed)
SECURITY_FINDINGS=1 TEST_DATABASE_URL=… npx vitest run tests/security

# cctv-admin-panel
npx vitest run src/security-static.test.ts src/state/auth/security-return-to.test.ts
```

When a finding is fixed: change its `finding(...)` to `it(...)`, move it to the
`fixed findings (regression)` block of its file, and update the table in section 5 with the fix
commit.
