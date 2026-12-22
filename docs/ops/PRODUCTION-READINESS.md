# Production readiness report

_Date: 2026-12-22. Covers `cctv-api` and `cctv-admin-panel`, branch `develop`._

## 1. Verdict

**Ready for a staging deployment. Not yet ready for production.**

The first-release scope is built, integrated and tested on a development machine, and the security
review has no open Critical or High finding. Production is held back by things that could not be
done from a development machine without Docker, hosting or a real camera:

1. The deployment stack (`deploy/`) has only ever run inside CI, never on a real host.
2. CI on GitHub is green on the code of this report (see section 5), but it is the only place the
   deployment stack has ever run.
3. No hosted staging database, no production hosting, DNS or TLS certificate exists yet.
4. Live view has been proven with a simulated camera only, never with camera hardware on a real
   network.
5. Production deployment needs the owner's explicit release authorization.

## 2. What is in the first release

| Area                                                                                            | State                                 |
| ----------------------------------------------------------------------------------------------- | ------------------------------------- |
| Sign-in, sessions, CSRF, MFA (TOTP), lockout, password change                                   | Built, tested, integrated             |
| Users, roles, permissions, privilege ceiling, data scope (organization / team / self, per site) | Built, tested, integrated             |
| Organization settings, sites, audit log                                                         | Built, tested, integrated             |
| Departments, employees, shifts, shift assignments                                               | Built, tested, integrated             |
| Attendance: check-in/out, breaks, idempotency, overnight shifts, corrections, admin adjustments | Built, tested, integrated             |
| Dashboard, attendance / working-hours / camera-health reports, CSV export                       | Built, tested, integrated             |
| Camera registry, encrypted camera credentials, SSRF allowlist, connection test, health checks   | Built, tested, integrated             |
| Live view (WHEP through MediaMTX), stream tokens, expiry, revocation                            | Built, tested with a simulated camera |
| Realtime invalidation events (Socket.IO)                                                        | Built, tested, integrated             |
| Employee self-service (same web app, role based)                                                | Built, tested, integrated             |

Deliberately **not** in this release: advanced report builder, scheduled reports, PWA and push
notifications, native mobile apps, publishing a phone camera, camera-assisted attendance
verification, video recording or archive, AI analysis, biometric recognition, payroll integrations.
Nothing records video: the gateway configuration has recording and playback switched off.

## 3. Verification evidence

"Lead" means the check was run by the engineering lead on the final code. "Engineer" means it was
run and reported by the engineer who did the work and was not repeated afterwards.

### API (`cctv-api`)

| Check                                                                           | Result                                                                                                                                                                 | Commit          | Run by   |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | -------- |
| `npm run lint`, `typecheck`, `build`, `openapi:check`                           | all exit 0                                                                                                                                                             | `1bd5402`       | Lead     |
| `npm test` (unit + integration on real PostgreSQL)                              | 55 files, 974 passed, 3 skipped (the three open Low findings, opt-in), 0 failed                                                                                        | `1bd5402`       | Lead     |
| `npm audit --omit=dev --audit-level=high`                                       | 0 vulnerabilities                                                                                                                                                      | `1bd5402`       | Lead     |
| Backup and restore drill (`pg_dump` → `pg_restore` into an empty database)      | identical row, index, constraint and trigger counts; append-only triggers reject UPDATE and DELETE on the restored copy; the built API boots on it and a sign-in works | `b950869` build | Lead     |
| Real-gateway suite `npm run test:streaming` (MediaMTX, simulated camera, Edge)  | 28 of 28                                                                                                                                                               | `e95a47b`       | Engineer |
| Smoke on the built server (employee day, manager approval, CSV, auditor denied) | 33 of 33                                                                                                                                                               | `270d5f5`       | Engineer |
| Migrate from an empty database, seed twice with identical counts                | pass                                                                                                                                                                   | `270d5f5`       | Engineer |

### Web (`cctv-admin-panel`)

| Check                                                                             | Result                                           | Commit    | Run by   |
| --------------------------------------------------------------------------------- | ------------------------------------------------ | --------- | -------- |
| `npm run lint`, `typecheck`, `build`, `api:types:check`                           | all exit 0                                       | `3350583` | Lead     |
| `npm test`                                                                        | 23 files, 299 passed, 0 failed                   | `3350583` | Lead     |
| `npm audit --omit=dev --audit-level=high`                                         | 0 vulnerabilities                                | `3350583` | Lead     |
| Playwright smoke against mocks (`npm run test:e2e`)                               | 4 of 4                                           | `3350583` | Lead     |
| Playwright on the real stack (`npm run test:e2e:real`: real API, real PostgreSQL) | 45 of 45 (API at `912bbb8`)                      | `3350583` | Lead     |
| Camera suite on the real stack (API, MediaMTX, simulated camera, Edge)            | 14 of 14, cross-origin and through the dev proxy | `bd0bd41` | Engineer |
| Unit tests at 10 instants × 2 timezones (midnight, month end, year end, leap day) | 20 of 20 runs green                              | `d72a298` | Engineer |

### Latency baseline

A small baseline, not a load test: the built API on the development machine (Windows, local
PostgreSQL 18, demo seed of 14 employees and 176 attendance days), 300 requests per endpoint at
10 concurrent, signed in as an administrator. Run by the lead at `1bd5402`.

```text
/health/ready                      p50   13 ms  p95   21 ms  max   50 ms   702 req/s  non-200: 0
/api/v1/auth/me                    p50   33 ms  p95   54 ms  max  189 ms   269 req/s  non-200: 0
/api/v1/employees                  p50   57 ms  p95   72 ms  max  303 ms   164 req/s  non-200: 0
/api/v1/attendance                 p50   51 ms  p95   70 ms  max  275 ms   183 req/s  non-200: 0
/api/v1/reports/attendance         p50  100 ms  p95  123 ms  max  207 ms   105 req/s  non-200: 0
/api/v1/reports/working-hours      p50   55 ms  p95   66 ms  max   75 ms   179 req/s  non-200: 0
/api/v1/dashboard/summary          p50   60 ms  p95   79 ms  max  239 ms   156 req/s  non-200: 0
/api/v1/audit-logs                 p50   38 ms  p95   45 ms  max   51 ms   262 req/s  non-200: 0
/api/v1/cameras                    p50   46 ms  p95   57 ms  max   74 ms   214 req/s  non-200: 0
```

It shows no pathological endpoint at this data size. It says nothing about behaviour with
thousands of employees or under real concurrency; that needs a load test on staging.

## 4. Security

Full detail: [`SECURITY-REVIEW.md`](SECURITY-REVIEW.md).

- Open Critical findings: **0**. Open High findings: **0**.
- 23 findings fixed, each with a regression test that runs in the normal suite. The last one
  (D-04, Medium) was fixed after the review was written and has not been re-reviewed.
- 3 Low findings remain open and should be fixed before production or accepted by the owner:
  - **D-01** — a registered e-mail can still be told from an unknown one by waiting 15 minutes
    before the fifth failed sign-in.
  - **D-02** — registering a camera triggers a connection probe that is not rate-limited
    (needs `cameras:manage`, stays inside the camera allowlist, is audited).
  - **D-03** — the production guard against a catch-all camera allowlist only refuses `/0`; two
    `/1` halves get through (operator configuration, not an attack path).
- Residual risks accepted for a single-instance first release: single-use MFA codes, lockout
  counters for unknown addresses, rate limits and the link between a login session and its stream
  sessions live in process memory unless Redis is configured. They are per instance and lost on
  restart; after a restart, signing out ends all of that user's streams (fails closed).
- No penetration test, TLS test or image scan has been done against a deployed environment.

## 5. CI/CD

- Workflows exist in both repositories: lint, typecheck, tests on real PostgreSQL, build,
  production dependency audit, secret scan, CodeQL, Docker image build with a vulnerability gate,
  least-privilege database role check, deploy-configuration check, and a production stack smoke.
- **CI is green on the final code**: all seven jobs of the API workflow passed at `efa7ce3`
  (lint/typecheck/test/build, dependency audit, secret scan, Docker image build and scan,
  least-privilege database roles, deploy configuration, production stack smoke), the web workflow
  passed at `3350583`, and CodeQL passed in both repositories. Seen through the public GitHub API
  on 2026-12-22; job logs were not read.
- The runs before that were red. The causes were the dependency advisories, one configuration
  test, the web lint, and a real defect in the proxy path guard (double slashes and backslashes
  were not refused) that the stack smoke caught.
- The release workflows are skeletons: no image has ever been published and the deploy jobs stop
  on purpose. Dependabot version updates are paused.

## 6. Not verified

- Anything under `deploy/` on a real host: the production compose stack, nginx, TLS, the database
  role scripts on a managed PostgreSQL.
- A hosted staging database: migrations, seed and backup/restore have only run on a local
  PostgreSQL 18.
- Real camera hardware, RTSP over UDP, ICE/TURN across networks, more than one API instance, Redis.
- Browsers other than Chromium and Edge. Load beyond the small baseline in section 3.
- The runbooks in this folder are written from the configuration and have not been rehearsed,
  except the backup/restore drill above.
- Local runs used Node 22.12; the repositories ask for Node 24 (API) and CI uses 24.

## 7. Before production

Must be done:

1. Keep CI green: it is the only place the Docker images and the deployment stack are built and
   booted.
2. Provide hosting, DNS and TLS; deploy to staging with [`DEPLOYMENT.md`](DEPLOYMENT.md); rehearse
   [`BACKUP-RESTORE.md`](BACKUP-RESTORE.md) and [`ROLLBACK.md`](ROLLBACK.md) there.
3. Test live view with at least one real camera on the real network (codec H.264 or VP8, audio
   disabled at the camera); decide whether a TURN server is needed.
4. Fix or accept D-01, D-02, D-03.
5. Set up backups, log shipping, uptime checks and alerting — none is provided out of the box
   (see [`MONITORING.md`](MONITORING.md)).
6. Fill in the security contact in `SECURITY.md` and the on-call table in
   [`INCIDENT-RESPONSE.md`](INCIDENT-RESPONSE.md).
7. Privacy and legal sign-off for workplace camera viewing and attendance data.
8. Explicit release authorization from the owner.

Should be done soon after:

- Store the stream-session ↔ login-session link in the database (small migration) and run Redis,
  before running more than one API instance.
- A re-encryption tool for camera credentials and MFA secrets after an encryption-key rotation
  (today rows are re-encrypted only when they are next edited), and a boot check that every key
  version still referenced by data is configured.
- Readiness probing from outside the host (today `/health/ready` is reachable only from inside).
- Minor API items: `TERMINATED` is accepted without a termination date; a user can be created
  with no role and a role with no permission; OpenAPI marks the break type as required although
  the API defaults it, and does not describe `retryAfterSeconds` on `423`.
- A friendlier text for server-side "missing field" validation messages.

## 8. Owner actions

- Close (do not merge) the 20 Dependabot pull requests opened before version updates were paused.
- Provide: hosted staging database, hosting, DNS, TLS, the repository variable
  `VITE_API_BASE_URL` for the web release workflow.
- Consider moving the workspace out of OneDrive (it syncs `node_modules`).
