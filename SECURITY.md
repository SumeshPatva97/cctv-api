# Security policy

This repository contains the API of the CCTV CRM: workforce attendance records and live camera
viewing. It handles employee data and video of people. Please report anything that could expose
either.

## Supported versions

No version has been released yet: the repository has no release tag and the package version is
`0.1.0`. Until the first release, security fixes are made on the `develop` branch only.

| Version                                  | Supported                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `develop` (unreleased)                   | Yes                                                                           |
| Released versions (`vMAJOR.MINOR.PATCH`) | None exist yet. The owner must state the support policy at the first release. |

## Reporting a vulnerability

**Contact: `<TO BE FILLED IN BY THE REPOSITORY OWNER — a monitored security contact or a private reporting channel>`**

No reporting address has been defined yet. Until the line above is filled in, there is no
confidential channel; the owner must provide one before the first production deployment.

Please:

- **Do not open a public issue, pull request or discussion** for a suspected vulnerability.
- Send a description of the problem, the affected endpoint or file, the steps to reproduce it,
  and what you think the impact is.
- Do not include real personal data, real credentials or real camera footage in the report.
  Use the development seed data or invented values.
- Test only against your own installation. Do not test against an installation operated by
  somebody else without their written permission, and do not try to view cameras or records
  that are not yours.

Response times, a disclosure timeline and credit for reporters have not been defined. The owner
must add them here together with the contact.

## Scope

In scope:

- The API in this repository (`src/`), its database schema and migrations (`prisma/`).
- The deployment configuration (`deploy/`, `Dockerfile`, `docker/mediamtx/`).
- The CI and release workflows (`.github/`).
- The way the API integrates the media gateway (authorization hook, stream sessions, camera
  credential handling).

Out of scope here (report to the respective project):

- The web application: repository `cctv-admin-panel`.
- Third-party software as such: MediaMTX, nginx, PostgreSQL, Redis, Node.js and npm packages.
  A vulnerable **version or configuration** used by this repository is in scope.
- Cameras and recorders, and the networks they are on.
- Findings that require a compromised host, a stolen `.env.production` or administrator rights
  in the application, unless they show that a documented protection does not hold.

Particularly valuable reports: reading or changing another organization's or another site's
data; viewing a camera without the permission for it; obtaining camera credentials, stream
addresses or encryption keys through any API response, log line, realtime event or audit row;
changing or deleting audit log or attendance event rows; bypassing MFA, the CSRF protection or
the rate limits; making the media gateway connect to an address outside the configured camera
networks.

## Security model in brief

- **Authentication.** Passwords are hashed with Argon2. Sessions use cookies: a 15-minute
  access token and a rotating refresh token stored only as a keyed hash; re-use of an old
  refresh token revokes the session. TOTP multi-factor authentication is available to every
  user and enforced for privileged roles in an organization created by the production
  bootstrap. Accounts lock for 15 minutes after 5 failed sign-ins.
  See [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md), section 2.
- **CSRF and origin.** Every state-changing request needs a signed double-submit CSRF token and
  an allowed `Origin`. CORS allows only the configured application origin.
- **Authorization.** Role-based permissions with a data scope (organization, team, self) and an
  optional site restriction per grant; cameras are additionally scoped by site and explicit
  assignment. Nothing about authorization is cached: disabling a user, changing roles or
  revoking a session applies to the next request. Records outside the caller's tenant or scope
  answer `404`. See [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md), section 3.
- **Audit trail.** Security-relevant actions are written to `audit_logs`; attendance history is
  written to `attendance_events`. Both tables are append-only, enforced by database triggers
  and by a runtime database role that has no privilege to update, delete or truncate them.
  See [`docs/DATABASE-CONSTRAINTS.md`](docs/DATABASE-CONSTRAINTS.md) and
  [`deploy/sql/`](deploy/sql/).
- **Secrets at rest.** Camera credentials and TOTP secrets are encrypted with AES-256-GCM using
  versioned keys that are supplied through the environment and never stored in the database.
  See [`docs/ops/SECRETS-ROTATION.md`](docs/ops/SECRETS-ROTATION.md).
- **Cameras and video.** **Nothing is recorded.** Live view is a pass-through from the camera to
  the browser through the media gateway. Each viewing needs a short-lived, single-camera stream
  session that the gateway validates against the API; issuing one is audited. Camera addresses
  must resolve inside an allowlist of networks (protection against server-side request
  forgery). Camera credentials and stream addresses are never returned, logged or audited.
  See [`docs/STREAMING.md`](docs/STREAMING.md) and
  [`docs/API-CONTRACT.md`](docs/API-CONTRACT.md), section 8.
- **Configuration.** In production the API refuses to start with short or placeholder secrets,
  a weak encryption key, insecure cookies, a non-https origin, an undecided proxy trust setting
  or a catch-all camera network (`src/config/env.ts`).
- **Deployment.** Only ports 80, 443 and the media port 8189 are published. Containers run as
  non-root with a read-only root file system and no capabilities; third-party images are pinned
  by digest. The reverse proxy forwards an allowlist of paths, so internal routes are not
  reachable from outside. See [`docs/ops/DEPLOYMENT.md`](docs/ops/DEPLOYMENT.md).
- **Supply chain.** CI runs a dependency audit, a secret scan over the full history, CodeQL and
  an image scan; Dependabot proposes updates (`.github/`).

## Known limits

Stated openly so that they are not reported as new findings:

- The API must run as a single replica; the realtime hub is per process.
- There is no tool to re-encrypt stored secrets after an encryption key rotation.
- The audit retention setting is stored but not enforced.
- The pinned media gateway cannot remove an audio track; audio must be disabled on the camera.
- Backups, monitoring, alerting and certificate renewal are the operator's responsibility and
  are not provided by this repository.

The findings of the internal security review, including those that are still open, and the
residual risks are listed in [`docs/ops/SECURITY-REVIEW.md`](docs/ops/SECURITY-REVIEW.md).

## Operations documentation

- [Deployment](docs/ops/DEPLOYMENT.md)
- [Backup and restore](docs/ops/BACKUP-RESTORE.md)
- [Rollback](docs/ops/ROLLBACK.md)
- [Monitoring](docs/ops/MONITORING.md)
- [Secrets rotation](docs/ops/SECRETS-ROTATION.md)
- [Incident response](docs/ops/INCIDENT-RESPONSE.md)
