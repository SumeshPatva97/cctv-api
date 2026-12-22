# Deployment runbook

This document describes how to install and upgrade the CCTV CRM production stack on one Docker
host. It is written for an operations engineer who has never seen the project.

> **Status of this procedure: written from the configuration, not yet rehearsed.**
> Nothing under `deploy/` has been executed on the development machine (there is no Docker on
> it). No production or staging host exists yet, no release tag exists and no image has been
> published. The only place where the deploy files are really executed is the GitHub Actions
> workflow `.github/workflows/ci.yml` (jobs "Deploy configuration", "Least-privilege database
> roles" and "Production stack smoke", which runs `deploy/scripts/stack-smoke.sh`). That job uses
> the bundled PostgreSQL overlay, a self-signed certificate, the reserved host names
> `*.cctv.test` and a loopback address. A managed PostgreSQL service, real DNS, a real
> certificate, a real firewall and real cameras have never been part of any run. Treat the first
> real installation as the rehearsal and correct this document as you go.

Related runbooks: [BACKUP-RESTORE.md](BACKUP-RESTORE.md), [ROLLBACK.md](ROLLBACK.md),
[MONITORING.md](MONITORING.md), [SECRETS-ROTATION.md](SECRETS-ROTATION.md),
[INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md).

## 1. What is deployed

| Container  | Image                                                      | Purpose                                                                                              | Reachable from outside the host                           |
| ---------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `proxy`    | `nginx:1.30.9-alpine3.24-slim` (pinned by digest)          | TLS termination, routing by host name, rate limits                                                   | `80/tcp`, `443/tcp`                                       |
| `web`      | `WEB_IMAGE` (built from the `cctv-admin-panel` repository) | The browser application (static files served by nginx on port 8080)                                  | No (only through `proxy`)                                 |
| `api`      | `API_IMAGE` (built from this repository)                   | The API and the realtime channel (port 4000). **Exactly one replica.**                               | No (only through `proxy`)                                 |
| `mediamtx` | `bluenviron/mediamtx:1.21.4` (pinned by digest)            | Media gateway: pulls RTSP from cameras, serves WebRTC to browsers. Nothing is recorded.              | `8189/udp` and `8189/tcp` (media); signalling via `proxy` |
| `redis`    | `redis:7.4.12-alpine3.22` (pinned by digest)               | Shared rate-limit counters and short-lived sign-in state. No persistence.                            | No                                                        |
| `migrate`  | `API_IMAGE`                                                | One-shot release step: applies database migrations and table privileges. Never started by `up`.      | No                                                        |
| `postgres` | `postgres:18.7-trixie` (pinned by digest)                  | **Optional** (`deploy/docker-compose.db.yml`): PostgreSQL inside the stack for single-host installs. | No                                                        |

PostgreSQL is expected to be an external, managed service. The overlay file
`deploy/docker-compose.db.yml` adds a PostgreSQL container for installations that have none; with
it, backups are entirely your responsibility (see [BACKUP-RESTORE.md](BACKUP-RESTORE.md)).

The API must run as a single replica. The realtime hub and the "access changed" events live in
the API process; there is no Redis adapter for them. Do not scale the `api` service.

## 2. Prerequisites

### 2.1 Host

- A Linux host with Docker Engine and the Docker Compose v2 plugin (`docker compose`, not
  `docker-compose`). The commands below use `--env-file`, `--profile` and `up --wait`.
- `openssl` and `curl` on the host (used for secret generation and verification).
- `psql` version 15 or newer on the machine from which you create the database roles
  (`deploy/sql/roles.sql` uses the `\getenv` meta-command). This is only needed with a managed
  database; with the bundled PostgreSQL the roles are created automatically.
- A checkout of this repository on the host, at the same version as the API image. The stack
  mounts files from it: `deploy/nginx/`, `deploy/sql/roles.sql` (overlay only) and
  `docker/mediamtx/mediamtx.yml`.
- Memory: the repository does not state a host size. The container limits in the compose files
  add up to about 1.9 GB (`api` 768 MB, `mediamtx` 512 MB, `proxy` 256 MB, `redis` 192 MB,
  `web` 128 MB), plus 1 GB for `postgres` with the overlay and 512 MB for `migrate` while it runs.

### 2.2 Network and firewall

| Direction | Port               | Why                                                                  |
| --------- | ------------------ | -------------------------------------------------------------------- |
| Inbound   | `80/tcp`           | Redirect to HTTPS and ACME http-01 challenges                        |
| Inbound   | `443/tcp`          | The three public host names                                          |
| Inbound   | `8189/udp`         | WebRTC media (ICE). Media does not pass through nginx.               |
| Inbound   | `8189/tcp`         | WebRTC media fallback for networks that block UDP                    |
| Outbound  | PostgreSQL port    | `api` and `migrate` to the managed database                          |
| Outbound  | RTSP (usually 554) | `mediamtx` to the camera network(s) listed in `CAMERA_ALLOWED_CIDRS` |
| Outbound  | `443/tcp`          | Pulling images from `ghcr.io` and Docker Hub                         |

Nothing else may be reachable from outside: not the API port 4000, not the web port 8080, not
the MediaMTX signalling port 8889 or its Control API 9997, not Redis 6379, not PostgreSQL 5432.
The compose files do not publish them; do not add `ports:` entries.

### 2.3 DNS

Create three records that point at the host, for example `app.example.com`, `api.example.com`
and `stream.example.com`. All three must share one registrable domain: the session cookies are
`SameSite=Lax` and host-only on the API host, and the web application calls the API host from
the application host.

### 2.4 TLS certificate

The proxy needs one certificate that covers all three host names, as two files named
`fullchain.pem` and `privkey.pem` in the directory given by `TLS_CERT_DIR`. Both files must be
readable by uid 101 (the unprivileged nginx user in the container).

Points that the configuration imposes:

- The proxy does not start without these two files (`deploy/nginx/snippets/tls.conf` loads them).
- The proxy serves ACME http-01 challenge files from the directory given by `ACME_WEBROOT` at
  `http://<host>/.well-known/acme-challenge/` for the three known host names.
- A certbot "live" directory contains symbolic links; mount a directory that holds real copies
  of the two files.

**Certificate issuance and renewal are not provided.** There is no certbot container, no renewal
timer and no reload hook in this repository. You must:

1. Obtain the first certificate before the proxy can start. Either use a method that does not
   need the proxy (a DNS challenge, or an ACME client in standalone mode while port 80 is still
   free), or start the proxy once with a temporary self-signed certificate and then use the
   webroot method. A throwaway certificate can be created the same way the CI scripts do it:

   ```bash
   openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=app.example.com" \
     -addext "subjectAltName=DNS:app.example.com,DNS:api.example.com,DNS:stream.example.com" \
     -keyout privkey.pem -out fullchain.pem
   ```

2. Copy the issued `fullchain.pem` and `privkey.pem` into `TLS_CERT_DIR` and make them readable
   by uid 101.
3. Schedule renewal yourself, copy the renewed files into `TLS_CERT_DIR`, and make nginx load
   them (for example by restarting the `proxy` service: `$C restart proxy`).
4. Monitor the expiry date (see [MONITORING.md](MONITORING.md)).

### 2.5 Images

The stack needs two application images, named by `API_IMAGE` and `WEB_IMAGE`.

- They are built and pushed to `ghcr.io` by `.github/workflows/release.yml` in each repository
  when a tag of the form `vMAJOR.MINOR.PATCH` is pushed (or the workflow is started by hand for
  an existing tag). **At the time of writing no tag exists in either repository, so no image has
  been published and the release workflows have never run.**
- The web image has the public API address compiled into it. Its release workflow refuses to
  build unless the repository variable `VITE_API_BASE_URL` is set to `https://<api host>/api/v1`.
  An image built for one API host cannot be used with another.
- Until the release workflow is in use you can build both images on a machine with Docker:

  ```bash
  # in the cctv-api repository
  docker build -t cctv-api:<version> .
  # in the cctv-admin-panel repository
  docker build -t cctv-admin-panel:<version> \
    --build-arg VITE_API_BASE_URL=https://api.example.com/api/v1 .
  ```

- Always deploy an immutable version tag or a digest (`ghcr.io/<owner>/cctv-api@sha256:…`).
  Never use `latest`; the release workflow does not publish it.
- The deploy jobs in `release.yml` are skeletons that only print an error. Deployment is manual.

## 3. Secrets and configuration

All configuration is in one file, `deploy/.env.production`, created from
`deploy/.env.production.example`. The file is ignored by git. Keep its content in your secrets
manager and never commit it.

```bash
cd deploy
cp .env.production.example .env.production
chmod 600 .env.production
```

File format rules: `KEY=value`, no quotes, no spaces around `=`, and no `$` in any value
(Compose would try to interpolate it).

### 3.1 Values to generate

Generate every secret on a trusted machine and store the output in the secrets manager.

```bash
# URL-safe secret, 64 characters. Use for: AUTH_ACCESS_SECRET, AUTH_REFRESH_SECRET,
# MEDIAMTX_AUTH_SHARED_SECRET, REDIS_PASSWORD, CCTV_APP_DB_PASSWORD, CCTV_MIGRATOR_DB_PASSWORD,
# POSTGRES_ADMIN_PASSWORD. Generate a different value for each.
openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n'

# Encryption key: base64 of exactly 32 random bytes. Use for ENCRYPTION_KEY_V1.
openssl rand -base64 32
```

| Variable                      | What it is                                                                                       | Rules enforced at start                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `AUTH_ACCESS_SECRET`          | Signing key of the access token, the MFA step token and the CSRF token                           | At least 32 characters; must not look like a placeholder                                  |
| `AUTH_REFRESH_SECRET`         | Key of the refresh-token hashes stored in the `sessions` table                                   | At least 32 characters; must differ from `AUTH_ACCESS_SECRET`                             |
| `ENCRYPTION_KEY_V1`           | AES-256-GCM key for camera credentials and TOTP secrets stored in the database                   | Base64 of exactly 32 bytes; a typed or repeated-byte key is refused                       |
| `MEDIAMTX_AUTH_SHARED_SECRET` | Password the media gateway presents to the API (user name `mediamtx`). Must be URL-safe.         | Required by the compose file always; at least 32 characters when `STREAMING_ENABLED=true` |
| `REDIS_PASSWORD`              | Password of the Redis container. Must be URL-safe (it is embedded in a URL).                     | Required by the compose file                                                              |
| `CCTV_APP_DB_PASSWORD`        | Password of the database role `cctv_app` (used by the running API). Must be URL-safe.            | Used in `DATABASE_URL`                                                                    |
| `CCTV_MIGRATOR_DB_PASSWORD`   | Password of the database role `cctv_migrator` (used only by the release step). Must be URL-safe. | Used in `MIGRATE_DATABASE_URL`                                                            |
| `POSTGRES_ADMIN_PASSWORD`     | Overlay only: password of the PostgreSQL superuser `cctv_admin`                                  | Required by `docker-compose.db.yml`                                                       |

The API refuses to start in production when a secret is shorter than 32 characters, when it
matches a placeholder pattern, when the encryption key is weak, when `COOKIE_SECURE` is not
`true`, when `TRUST_PROXY` is not set explicitly, when the application origin is not `https`,
when `CAMERA_ALLOWED_CIDRS` contains an entry ending in `/0`, or when streaming is enabled and
the public gateway URL is not `https`. It prints every problem in one message that starts with
`Invalid environment configuration:` and exits. The compose file already sets `COOKIE_SECURE`,
the origins and the gateway URL correctly from the three host names.

### 3.2 Values to decide

| Variable                              | Decide                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `API_IMAGE`, `WEB_IMAGE`              | The image references to deploy (section 2.5).                                                                                                                            |
| `APP_HOST`, `API_HOST`, `STREAM_HOST` | The three public host names (section 2.3).                                                                                                                               |
| `TLS_CERT_DIR`, `ACME_WEBROOT`        | Host directories for the certificate and for ACME challenge files (section 2.4).                                                                                         |
| `DATABASE_URL`                        | Connection string of the role `cctv_app`. Managed service: `sslmode=require` (or `verify-full`). `connection_limit` is the connection pool size of the API process.      |
| `MIGRATE_DATABASE_URL`                | Connection string of the role `cctv_migrator`. Never give this URL to the API.                                                                                           |
| `TRUST_PROXY`                         | `1` for this stack (one trusted proxy: the bundled nginx). Raise it only if another load balancer sits in front of nginx.                                                |
| `MONITORING_ALLOW`                    | One network (CIDR) that may call `https://<API_HOST>/health/ready`. See the warning in [MONITORING.md](MONITORING.md): the default value closes this route to everybody. |
| `STREAMING_ENABLED`                   | `false` keeps every camera and live-view feature inert. Attendance never depends on it. Start with `false` and enable streaming as a second step (section 4.9).          |
| `MEDIAMTX_PUBLIC_HOSTS`               | Public IP address(es) or DNS name(s) at which browsers reach port 8189 of this host. The gateway refuses to start without it, even while streaming is disabled.          |
| `CAMERA_ALLOWED_CIDRS`                | The camera network(s) only. Empty means that no camera can be registered. Never list the Docker networks, loopback, link-local or metadata ranges.                       |
| `WEBRTC_ICE_SERVERS`                  | `[]` when port 8189 is directly reachable. A TURN server is needed only for viewers whose firewall blocks 8189 on both UDP and TCP; none is provided.                    |
| `LOG_LEVEL`                           | `info`. Do not run `debug` in production.                                                                                                                                |

With the bundled PostgreSQL the two URLs use the host name `postgres` and `sslmode=disable`
(the traffic stays on the internal Docker network):

```text
DATABASE_URL=postgresql://cctv_app:<CCTV_APP_DB_PASSWORD>@postgres:5432/cctv_crm?sslmode=disable&connection_limit=10
MIGRATE_DATABASE_URL=postgresql://cctv_migrator:<CCTV_MIGRATOR_DB_PASSWORD>@postgres:5432/cctv_crm?sslmode=disable
```

### 3.3 Validate the file

Every command in the runbooks uses the shell variable `C` as shorthand. Run all commands from
the `deploy/` directory.

```bash
cd deploy
# Managed PostgreSQL:
C="docker compose --env-file .env.production -f docker-compose.prod.yml"
# Bundled PostgreSQL (single-host install):
C="docker compose --env-file .env.production -f docker-compose.prod.yml -f docker-compose.db.yml"

$C config -q      # prints nothing and exits 0 when every required variable is set
```

## 4. First deployment, step by step

### 4.1 Prepare the host

1. Check out this repository at the version you deploy.
2. Create `deploy/.env.production` (section 3) and validate it (section 3.3).
3. Put the certificate files in `TLS_CERT_DIR` (section 2.4).
4. If the images are in a private registry, log in on the host (`docker login ghcr.io`).

### 4.2 Create the database roles

Two roles separate what the application may do from what a release may do:

- `cctv_migrator` owns every table. It is used only by the one-shot `migrate` service.
- `cctv_app` is the running API. It may read, insert and update, delete only from a short list
  of tables, and never truncate. On the two append-only tables (`audit_logs` and
  `attendance_events`) it may only read and insert.

**Managed PostgreSQL.** Create an empty database (the examples call it `cctv_crm`). Then run
`deploy/sql/roles.sql` once, connected to that database as its administrator. The passwords are
read from the environment so that they do not appear on the command line:

```bash
# from the repository root, on a machine with psql 15+
export CCTV_MIGRATOR_DB_PASSWORD='<value from the secrets manager>'
export CCTV_APP_DB_PASSWORD='<value from the secrets manager>'
psql "postgresql://<admin>@<db-host>:5432/cctv_crm" -v ON_ERROR_STOP=1 -f deploy/sql/roles.sql
unset CCTV_MIGRATOR_DB_PASSWORD CCTV_APP_DB_PASSWORD
```

The script is idempotent. It fails instead of creating a role without a password. If the
cluster logs DDL statements (`log_statement` is `ddl` or `all`) the `ALTER ROLE … PASSWORD`
statements reach the server log; on such clusters set the two passwords with `\password` in
`psql` afterwards. This script has only ever been run by CI against a PostgreSQL container
where the administrator is a superuser; it has not been run against a managed service, where
the administrator account usually has fewer rights.

**Bundled PostgreSQL.** Nothing to run by hand. The overlay mounts `roles.sql` into the
container, and PostgreSQL executes it once when the data volume is first initialised. Start the
database and wait until it is healthy:

```bash
$C up -d --wait --wait-timeout 120 postgres
```

### 4.3 Run the release step (migrations and privileges)

```bash
$C --profile release run --rm migrate
```

This one command runs, as `cctv_migrator`: `prisma migrate deploy` (applies pending migrations),
then `prisma db execute --file deploy/sql/grants.sql --schema prisma/schema.prisma` (re-applies
the table privileges of `cctv_app`), then `prisma migrate status`. The API never runs
migrations when it starts. The release step must be run again for every upgrade (section 6).

### 4.4 Prove the least-privilege setup

Run `deploy/sql/verify-least-privilege.sql` as `cctv_app`. It modifies nothing and is safe to
run against production. It fails (non-zero exit) if the role can update, delete or truncate the
append-only tables, drop or disable their triggers, create objects, or read the migration
bookkeeping, and also if one of the two append-only triggers is missing or disabled.

```bash
# Managed PostgreSQL (from the repository root):
PGPASSWORD='<CCTV_APP_DB_PASSWORD>' psql "postgresql://cctv_app@<db-host>:5432/cctv_crm" \
  -v ON_ERROR_STOP=1 -f deploy/sql/verify-least-privilege.sql

# Bundled PostgreSQL (from deploy/):
$C exec -T -e PGPASSWORD='<CCTV_APP_DB_PASSWORD>' postgres \
  psql -h 127.0.0.1 -U cctv_app -d cctv_crm -v ON_ERROR_STOP=1 -f - < sql/verify-least-privilege.sql
```

The output must end with the notice `least-privilege verification passed` followed by a table
of privileges per table.

### 4.5 Create the first administrator (bootstrap)

A production database is never seeded with demonstration data. The seed program refuses to run
in production unless `ALLOW_PRODUCTION_SEED=bootstrap` is set, and then it creates only the
permission catalogue, the six system roles, one organization and one super administrator.

```bash
read -rs -p 'One-time administrator password: ' BOOTSTRAP_PW; echo
$C run --rm --no-deps \
  -e ALLOW_PRODUCTION_SEED=bootstrap \
  -e "BOOTSTRAP_ORGANIZATION_NAME=Example Organization" \
  -e BOOTSTRAP_ORGANIZATION_TIMEZONE=UTC \
  -e BOOTSTRAP_ADMIN_EMAIL=admin@example.com \
  -e "BOOTSTRAP_ADMIN_PASSWORD=$BOOTSTRAP_PW" \
  api node dist/seed/run.js
unset BOOTSTRAP_PW
```

Facts about the bootstrap that matter:

- The password must be 10 to 128 characters long and must not be the documented development
  password.
- `BOOTSTRAP_ORGANIZATION_TIMEZONE` is an IANA time zone name (for example `Asia/Kolkata`). It
  decides the local work date of attendance records. If it is omitted the organization is
  created with `UTC`; if the name is omitted the organization is called `Organization`.
- The account is created with "must change password" set.
- The organization is created with MFA enforced for privileged roles. After changing the
  password the administrator must enrol a TOTP authenticator before anything else opens.
- Running the command again with the same e-mail address changes nothing: an existing account
  is never reset from the environment. Running it with a different e-mail address creates an
  additional super administrator in the existing organization.
- The bootstrap variables are not read by the running stack. Do not put them in
  `.env.production`.
- The bootstrap does not write an audit log row. Record who ran it and when.

### 4.6 Start the stack

```bash
$C up -d --wait --wait-timeout 180
$C ps -a
```

This starts `redis`, `mediamtx`, `api`, `web` and `proxy` (and keeps `postgres` running with the
overlay). The `proxy` waits for the API to be healthy.

### 4.7 First sign-in and MFA enrolment

1. Open `https://app.example.com` and sign in with the bootstrap e-mail address and password.
2. The application demands a new password (API: `POST /api/v1/auth/change-password`).
3. The application then demands MFA enrolment: add the offered secret to a TOTP authenticator
   and confirm with a code (API: `POST /api/v1/auth/mfa/setup`, then `POST /api/v1/auth/mfa/enable`).
   Until this is done every endpoint outside `/api/v1/auth` answers `403 MFA_ENROLLMENT_REQUIRED`.
4. Create personal administrator accounts for the people who will operate the system, so that
   the bootstrap account is not shared. Keep at least two super administrators: the API refuses
   to leave an organization without an active super administrator, but it cannot help a single
   administrator who loses the authenticator (see [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)).

### 4.8 Verify

Run the checklist in section 7.

### 4.9 Enable cameras and live view (second step)

1. Open `8189/udp` and `8189/tcp` on the firewall.
2. In `.env.production` set `STREAMING_ENABLED=true`, `MEDIAMTX_PUBLIC_HOSTS` to the public
   address of the host, and `CAMERA_ALLOWED_CIDRS` to the camera network(s).
3. Apply: `$C up -d --wait --wait-timeout 180`.
4. Disable audio on every camera's stream profile at the device. The pinned gateway version
   cannot strip an audio track, and the web client never requests audio.
5. Test live view from the networks your users really use. WebRTC through real firewalls and
   address translation has never been tested for this project (`docs/STREAMING.md`, section 15).

## 5. How the three public hosts map to nginx

The `proxy` container listens on 8080 (published as 80) and 8443 (published as 443). Its server
blocks are rendered at container start from `deploy/nginx/templates/*.template`, with
`APP_HOST`, `API_HOST`, `STREAM_HOST` and `MONITORING_ALLOW` substituted.

| Public address                   | Template                  | Upstream        | What is forwarded                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http://` any of the three hosts | `00-common.conf.template` | none            | `/.well-known/acme-challenge/` is served from `ACME_WEBROOT`; everything else is redirected to `https`.                                                                                                                                |
| `https://<APP_HOST>`             | `10-app.conf.template`    | `web:8080`      | `GET` and `HEAD` only (anything else is `405`). The web container adds the Content-Security-Policy and the other browser security headers; the proxy adds HSTS.                                                                        |
| `https://<API_HOST>`             | `20-api.conf.template`    | `api:4000`      | An allowlist: `/api/v1/`, `/socket.io/` (WebSocket upgrade), `/health/live` (public) and `/health/ready` (only from `MONITORING_ALLOW`). Everything else is answered `404` by nginx; in particular `/internal/` never reaches the API. |
| `https://<STREAM_HOST>`          | `30-stream.conf.template` | `mediamtx:8889` | Only the WHEP signalling paths `/cam_<32 hex>/whep` and `/cam_<32 hex>/whep/<uuid>` with `OPTIONS`, `POST`, `DELETE`, `PATCH`. The video itself does **not** pass through nginx: browsers send it directly to port 8189 of the host.   |
| Unknown host name over `http`    | `00-common.conf.template` | none            | The connection is closed without a response.                                                                                                                                                                                           |
| Unknown or missing name over TLS | `00-common.conf.template` | none            | The TLS handshake is refused; no certificate is revealed.                                                                                                                                                                              |

Other behaviour of the proxy that operators meet:

- Rate limits per client address (`deploy/nginx/nginx.conf`): 30 requests per second for the API
  in general, 1 per second with a burst of 60 for the credential endpoints (`login`,
  `mfa/verify`, `refresh`, `change-password`), 3 per second for reports and the dashboard,
  5 per second for WHEP. A request over the limit is answered `429` with the API's JSON error
  format and the code `RATE_LIMITED`. The API has its own limits and the account lockout on top.
- When the API container is down the proxy answers `503` with the code `SERVICE_UNAVAILABLE`.
- Request bodies larger than 128 kB are refused on the API host (`413`).
- The proxy overwrites `X-Forwarded-For` with the address it saw. This is what `TRUST_PROXY=1`
  relies on for rate limits, audit rows and session records.
- The proxy re-resolves the container names every 10 seconds, so a recreated `api`, `web` or
  `mediamtx` container is picked up without reloading nginx.

## 6. Upgrade procedure (with migrations)

Rules that make an upgrade reversible:

- A migration must be backward compatible with the previous application version ("expand"
  first: add tables and nullable columns; remove or rename only in a later release, after no
  running version uses the old shape). Only then can the application be rolled back without
  touching the database. See [ROLLBACK.md](ROLLBACK.md).
- Release the API first and the web application second. Roll back in the opposite order.
- The stack has one API replica, so recreating the `api` container causes a short interruption.
  The proxy answers `503 SERVICE_UNAVAILABLE` meanwhile, and open live views and realtime
  connections are dropped. Choose a quiet moment (not a shift change).

Steps:

1. **Read the release notes** and check whether the release contains a migration
   (`prisma/migrations/`) or a new required variable (compare `deploy/.env.production.example`
   of the new version with your `.env.production`).
2. **Record the current state** so that you can go back: the current values of `API_IMAGE` and
   `WEB_IMAGE` (prefer digests), and a copy of `.env.production`.
3. **Back up the database** (pre-release dump, [BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 3).
4. **Export the container logs** if you do not ship them elsewhere. Recreating a container
   discards its log (`$C logs --no-color --timestamps api > api-before-upgrade.log`).
5. Update the repository checkout on the host to the new version (the nginx templates, the
   MediaMTX configuration and the SQL files are mounted from it).
6. Set the new `API_IMAGE` (and `WEB_IMAGE`) in `.env.production`, then:

   ```bash
   $C config -q
   $C pull
   $C --profile release run --rm migrate      # migrations + privileges, as cctv_migrator
   $C up -d --wait --wait-timeout 180
   $C ps -a
   ```

   If the release step fails, stop: do not start the new API. The role `cctv_migrator` waits at
   most 15 seconds for a lock and then fails instead of blocking every API request behind it;
   in that case simply run the release step again. For any other failure follow
   [ROLLBACK.md](ROLLBACK.md).

7. Run the verification checklist (section 7).
8. Watch the logs and the error rate for at least 15 minutes ([MONITORING.md](MONITORING.md)).

A release without a migration uses exactly the same steps; the release step then reports that
there is nothing to apply and only re-applies the privileges.

## 7. Post-deployment verification checklist

Run this after every installation, upgrade and rollback.

| #   | Check                                     | How                                                                                                                                                                          | Expected                                                                                                                    |
| --- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | Containers                                | `$C ps -a`                                                                                                                                                                   | `api`, `web`, `proxy`, `redis`, `mediamtx` running; `api`, `proxy`, `redis` healthy                                         |
| 2   | Liveness (public)                         | `curl -fsS https://api.example.com/health/live`                                                                                                                              | `{"status":"ok"}`                                                                                                           |
| 3   | Readiness (from inside the API container) | `$C exec -T api node -e "fetch('http://127.0.0.1:4000/health/ready').then((r) => r.text()).then((t) => console.log(t))"`                                                     | `"status":"ok"`, `"database":"ok"`, `"redis":"ok"`, and `"streaming":"ok"` (or `"disabled"` when `STREAMING_ENABLED=false`) |
| 4   | Migration status                          | Output of the release step in section 6, last command (`prisma migrate status`)                                                                                              | Database schema is up to date                                                                                               |
| 5   | HTTP to HTTPS                             | `curl -sI http://app.example.com/`                                                                                                                                           | `301` to `https://app.example.com/`                                                                                         |
| 6   | Web application                           | `curl -sI https://app.example.com/`                                                                                                                                          | `200`, with `content-security-policy` naming the API and stream hosts and `strict-transport-security`                       |
| 7   | Internal routes are closed                | `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.example.com/internal/mediamtx/auth`                                                                            | `404`                                                                                                                       |
| 8   | Readiness is not public                   | `curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/health/ready` from the internet                                                                            | `404`                                                                                                                       |
| 9   | Sign-in                                   | Sign in at `https://app.example.com` with a real account, including the MFA code                                                                                             | The dashboard opens; no error banner                                                                                        |
| 10  | A check-in                                | Sign in as a user that has the permission `attendance:self` **and** a linked employee record (the bootstrap administrator has no employee record). Check in, then check out. | The status changes to "working" and back; the day appears in the attendance list                                            |
| 11  | A live view (only with streaming enabled) | As a user with `cameras:view_live`, open a camera that is online, from a network outside the data centre                                                                     | Video appears within a few seconds, with no audio; closing the tile ends the stream                                         |
| 12  | Closed ports                              | From another machine, try to connect to ports 4000, 5432, 6379, 8080, 8889 and 9997 of the host                                                                              | All refused or filtered                                                                                                     |
| 13  | Logs                                      | `$C logs --no-color --tail 50 api`                                                                                                                                           | A line `cctv-api listening`; no lines with `"level":"error"` or `"level":"fatal"`                                           |

Checks 2, 5, 6, 7, 8 and the sign-in of the bootstrap administrator are the same probes that
`deploy/scripts/stack-smoke.sh` performs in CI against the throwaway stack. Checks 10, 11 and 12
have never been performed against a deployed stack.

## 8. What is not provided

- Automated deployment. The deploy jobs of `.github/workflows/release.yml` are placeholders.
- A staging environment.
- Certificate issuance and renewal.
- Backups, log shipping, metrics and alerting (see the other runbooks).
- High availability: one host, one API replica, no load balancer, no database replica.
- A TURN server for viewers behind firewalls that block port 8189.
