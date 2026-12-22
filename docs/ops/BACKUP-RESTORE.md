# Backup and restore

This document says what must be backed up, how to take and restore a PostgreSQL backup, how
often, and how to prove that a restore works.

> **Status of this procedure: written from the configuration, not yet rehearsed.**
> No backup of this system has ever been taken or restored. Nothing under `deploy/` has been
> executed on the development machine (there is no Docker on it), and the CI jobs that do run
> the deploy files never run `pg_dump` or `pg_restore`. **Automated backups are not provided:**
> the repository contains no backup script, no schedule, no backup container and no
> WAL-archiving configuration. Until a restore drill (section 5) has been completed and this
> banner replaced with its date and result, assume that restoring does not work.

The commands use the shorthand `C` defined in [DEPLOYMENT.md](DEPLOYMENT.md), section 3.3, and
are run from the `deploy/` directory unless a path says otherwise.

## 1. What must be backed up

| Item                                                               | Where it lives                                        | Back up?               | Why                                                                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL database                                                | Managed service, or the Docker volume `postgres-data` | **Yes**                | All business data: users, roles, employees, shifts, attendance, corrections, the camera registry, the audit log.                                            |
| Encryption keys `ENCRYPTION_KEY_V<n>` (every version still in use) | `deploy/.env.production` and your secrets manager     | **Yes, separately**    | Without them the encrypted columns of a restored database cannot be read (section 1.1).                                                                     |
| The rest of `deploy/.env.production`                               | Host and secrets manager                              | **Yes**                | Host names, connection strings, the other secrets. All of them can be regenerated, at the cost described in [SECRETS-ROTATION.md](SECRETS-ROTATION.md).     |
| TLS certificate and private key                                    | `TLS_CERT_DIR` on the host                            | Optional               | Can be issued again.                                                                                                                                        |
| Redis                                                              | `redis` container, memory only                        | No                     | It holds rate-limit counters and short-lived sign-in state only, and is started without persistence. Losing it resets rate-limit windows, nothing else.     |
| Media gateway (MediaMTX)                                           | `mediamtx` container, memory only                     | No                     | Camera paths are kept in memory and are re-created by the API within about 30 seconds after a gateway restart. Its configuration file is in the repository. |
| Web and API containers                                             | Images in the registry                                | No                     | Stateless. Keep the image references of the deployed versions.                                                                                              |
| Video                                                              | Nowhere                                               | **Nothing to back up** | **Nothing is recorded from cameras.** See below.                                                                                                            |

**No video is stored.** The gateway is configured with `record: false` and `playback: false`
(`docker/mediamtx/mediamtx.yml`). Live view is a pass-through from the camera to the browser.
There are no recordings, snapshots or evidence files anywhere in this system, so there is no
video to back up, to restore or to leak from a backup. If recording is ever introduced it needs
its own retention and backup design.

### 1.1 Why a database backup is useless for camera credentials without the encryption keys

Two columns hold secrets encrypted by the API with AES-256-GCM before they reach the database:

- `camera_secrets.encrypted_config` holds each camera's RTSP path, user name and password. The
  column `camera_secrets.key_version` says which key encrypted the row.
- `users.mfa_secret_encrypted` holds each user's TOTP secret, in the form `v<n>:<ciphertext>`.

The keys are the `ENCRYPTION_KEY_V<n>` environment variables. They are never written to the
database, and a database dump contains only ciphertext. Each ciphertext is also bound to its
owner (the camera id or the user id), so it cannot be moved to another row.

If you restore a database and do not have the key version that a row names:

- **Cameras:** the API cannot build the camera's stream address. The camera cannot be
  provisioned at the gateway, tested or viewed. The only way out is to enter the stream path,
  user name and password of **every** camera again (`PATCH /api/v1/cameras/:cameraId` with
  `rtspPath`, `username` and `password`). The camera names, sites and assignments survive.
- **MFA:** users with MFA enabled cannot complete sign-in. An administrator must reset each
  user's MFA (`POST /api/v1/users/:userId/reset-mfa`) and the user must enrol again. If every
  administrator is affected, nobody can sign in to do that; see "Every administrator is locked
  out" in [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md).

Therefore:

- Back up the encryption keys in the secrets manager, **not** next to the database backups. A
  backup store that holds both the dump and the keys gives an attacker the camera passwords.
- Keep every key version for as long as any row or any retained backup still refers to it
  (see [SECRETS-ROTATION.md](SECRETS-ROTATION.md), section 5).

Losing the other secrets is less serious. Without `AUTH_ACCESS_SECRET` and `AUTH_REFRESH_SECRET`
everyone simply has to sign in again. Passwords are stored as one-way hashes and need no key.

## 2. Prerequisites for the commands

- `pg_dump` and `pg_restore` must be version 18 or newer (the server is PostgreSQL 18). With
  the bundled PostgreSQL, run them inside the `postgres` container, where they match the server.
- Dump as the role `cctv_migrator`. It owns every table, including the migration bookkeeping
  table `_prisma_migrations`. The runtime role `cctv_app` cannot be used: it has no access to
  `_prisma_migrations`, so its dump would fail or be incomplete.
- Take the password from the secrets manager and pass it in the `PGPASSWORD` environment
  variable. The examples show a placeholder in the command for readability; in practice read
  the value into a shell variable first (`read -rs`) so that it does not end up in the shell
  history.
- The container file systems are read-only. Write the dump on the host by redirecting standard
  output, as shown below.

## 3. Taking a backup with `pg_dump`

**Managed PostgreSQL.** Enable the provider's automated encrypted backups and point-in-time
recovery; they are the primary backup. Take a logical dump in addition, before every release
and on a schedule, because it is independent of the provider and restorable anywhere:

```bash
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
PGPASSWORD='<CCTV_MIGRATOR_DB_PASSWORD>' pg_dump \
  --dbname="postgresql://cctv_migrator@<db-host>:5432/cctv_crm?sslmode=require" \
  --format=custom --file="cctv_crm-$STAMP.dump"
```

**Bundled PostgreSQL** (run from `deploy/`):

```bash
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
$C exec -T -e PGPASSWORD='<CCTV_MIGRATOR_DB_PASSWORD>' postgres \
  pg_dump -h 127.0.0.1 -U cctv_migrator -d cctv_crm --format=custom > "cctv_crm-$STAMP.dump"
```

After every dump:

1. Check that the file is a readable archive: `pg_restore --list "cctv_crm-$STAMP.dump" | head`
   (with the bundled PostgreSQL:
   `$C exec -T postgres pg_restore --list < "cctv_crm-$STAMP.dump" | head`).
2. Record the row counts of the main tables next to the dump (the query is in section 5.3).
   They are the reference for verifying a restore.
3. Encrypt the file and copy it to storage outside the host. **Encryption and off-host copy are
   not provided**; use your organization's standard tool. An unencrypted dump contains personal
   data of employees.
4. Record the image versions (`API_IMAGE`, `WEB_IMAGE`) that were running. A dump can only be
   used by an application version whose migrations match it.

`pg_dump` does not include the database roles or their passwords. They are re-created by
`deploy/sql/roles.sql` during a restore.

## 4. Schedule and retention (recommendation)

The plan requires the recovery objectives (how much data may be lost, how long recovery may
take) to be agreed with the business. They have not been defined. Until they are, use this:

| Backup                                    | When                                  | Keep                                               |
| ----------------------------------------- | ------------------------------------- | -------------------------------------------------- |
| Provider point-in-time recovery (managed) | Continuous                            | At least 7 days                                    |
| Logical dump (`pg_dump`)                  | Every night, outside working hours    | 7 daily, 4 weekly, 12 monthly                      |
| Pre-release dump                          | Immediately before every release step | Until the release after the next one is in service |
| Secrets (`.env.production`)               | On every change                       | Every version in the secrets manager's history     |

Notes:

- With the bundled PostgreSQL there is **no point-in-time recovery**: WAL archiving is not
  configured in `deploy/docker-compose.db.yml`. A nightly dump means that up to one day of
  attendance records can be lost. If that is not acceptable, use a managed database.
- Attendance and audit data are the records of working time. Decide the retention of backups
  together with the retention policy for that data; a backup keeps personal data alive after it
  has been removed from the live system. The organization setting `auditRetentionDays` exists
  but is **not enforced** by the application (`docs/DATABASE-CONSTRAINTS.md`, section 3), so it
  does not shorten anything by itself.
- **Scheduling and the monitoring of backup success are not provided.** Use the host's scheduler
  and alert when a night passes without a new, non-empty dump ([MONITORING.md](MONITORING.md)).

## 5. Restore

Always restore into a **new, empty database** and switch the application to it afterwards.
Never restore over the live database: if the restore fails half-way you have neither.

In the examples the new database is called `cctv_crm_restore`.

### 5.1 Restore procedure

1. **Stop writes** (skip for a drill on a separate host): `$C stop api`. Users see
   `503 SERVICE_UNAVAILABLE`.

2. **Create the empty database** as the cluster administrator.

   ```bash
   # Managed PostgreSQL:
   psql "postgresql://<admin>@<db-host>:5432/postgres" -c 'CREATE DATABASE cctv_crm_restore'
   # Bundled PostgreSQL:
   $C exec -T -e PGPASSWORD='<POSTGRES_ADMIN_PASSWORD>' postgres \
     psql -h 127.0.0.1 -U cctv_admin -d postgres -c 'CREATE DATABASE cctv_crm_restore'
   ```

3. **Create the roles and the database-level privileges** by running `deploy/sql/roles.sql`
   against the new database. The roles are cluster-wide, so on the same cluster this only
   re-applies the settings; use the current passwords so that nothing else changes.

   ```bash
   # Managed PostgreSQL (from the repository root):
   export CCTV_MIGRATOR_DB_PASSWORD='<current value>' CCTV_APP_DB_PASSWORD='<current value>'
   psql "postgresql://<admin>@<db-host>:5432/cctv_crm_restore" -v ON_ERROR_STOP=1 -f deploy/sql/roles.sql
   unset CCTV_MIGRATOR_DB_PASSWORD CCTV_APP_DB_PASSWORD

   # Bundled PostgreSQL: the file is mounted in the container and the two passwords are
   # already in the container's environment.
   $C exec -T -e PGPASSWORD='<POSTGRES_ADMIN_PASSWORD>' postgres \
     psql -h 127.0.0.1 -U cctv_admin -d cctv_crm_restore -v ON_ERROR_STOP=1 \
     -f /docker-entrypoint-initdb.d/10-roles.sql
   ```

4. **Restore the dump as `cctv_migrator`**, without the ownership and privilege statements of
   the dump. Every object is then owned by `cctv_migrator`, exactly as after a normal release.

   ```bash
   # Managed PostgreSQL:
   PGPASSWORD='<CCTV_MIGRATOR_DB_PASSWORD>' pg_restore --no-owner --no-privileges --exit-on-error \
     --dbname="postgresql://cctv_migrator@<db-host>:5432/cctv_crm_restore?sslmode=require" \
     cctv_crm-<STAMP>.dump
   # Bundled PostgreSQL:
   $C exec -T -e PGPASSWORD='<CCTV_MIGRATOR_DB_PASSWORD>' postgres \
     pg_restore -h 127.0.0.1 -U cctv_migrator -d cctv_crm_restore \
     --no-owner --no-privileges --exit-on-error < cctv_crm-<STAMP>.dump
   ```

5. **Re-apply the table privileges of the runtime role** with `deploy/sql/grants.sql`, as
   `cctv_migrator`. The simplest way is the release step pointed at the restored database: it
   applies no migration (the dump is already at its version), runs `grants.sql` and prints the
   migration status.

   ```bash
   $C --profile release run --rm \
     -e 'DATABASE_URL=postgresql://cctv_migrator:<CCTV_MIGRATOR_DB_PASSWORD>@<db-host>:5432/cctv_crm_restore?sslmode=require' \
     migrate
   ```

   With the bundled PostgreSQL the host is `postgres` and the URL ends in `?sslmode=disable`.
   Use an API image of the **same version that produced the dump**. If you use a newer image,
   this step also applies the newer migrations, which is correct only when you intend to run
   that newer version.

6. **Verify** (section 5.3).

7. **Switch the application** to the restored database: change the database name in
   `DATABASE_URL` and `MIGRATE_DATABASE_URL` in `.env.production`, then
   `$C up -d --wait --wait-timeout 180` and run the checklist of
   [DEPLOYMENT.md](DEPLOYMENT.md), section 7.

8. Keep the damaged database until the incident is closed, then drop it deliberately.

What users notice after a restore: everything recorded after the dump is gone (attendance
events, corrections, audit rows, new users). Login sessions are those of the dump, so most users
must sign in again. Tell the people affected which period has to be re-entered through
attendance corrections.

### 5.2 Restore drill

Run a drill at least every quarter and before every major release (requirement of the project
plan), and the first one before go-live.

1. Use a separate host or, at minimum, a separate database on the same cluster. Never switch
   the production application during a drill.
2. Take the most recent scheduled dump from the off-host storage (not a fresh one: the drill
   tests the real backup chain, including decryption of the backup file).
3. Take the secrets from the secrets manager, not from the production host.
4. Follow section 5.1, steps 2 to 6. For the sign-in check, start a second stack on the drill
   host with a copy of `.env.production` that points at the restored database.
5. Measure the time from "start" to "sign-in works". That is your real recovery time.
6. Write down the date, the dump used, the duration, every deviation from this document, and
   correct the document.

### 5.3 How to verify a restore

A restore is verified only when all five checks pass.

1. **Row counts match the reference recorded with the dump.** Run as `cctv_migrator`:

   ```sql
   SELECT 'organizations' AS table_name, count(*) FROM organizations
   UNION ALL SELECT 'users', count(*) FROM users
   UNION ALL SELECT 'employees', count(*) FROM employees
   UNION ALL SELECT 'attendance_days', count(*) FROM attendance_days
   UNION ALL SELECT 'attendance_events', count(*) FROM attendance_events
   UNION ALL SELECT 'work_sessions', count(*) FROM work_sessions
   UNION ALL SELECT 'correction_requests', count(*) FROM correction_requests
   UNION ALL SELECT 'cameras', count(*) FROM cameras
   UNION ALL SELECT 'camera_secrets', count(*) FROM camera_secrets
   UNION ALL SELECT 'audit_logs', count(*) FROM audit_logs
   ORDER BY 1;
   ```

   Also compare the newest rows with what you expect:
   `SELECT max(created_at) FROM audit_logs;` must be close to the time of the dump.

2. **Migration status is clean.** The release step of section 5.1 (step 5) ends with
   `prisma migrate status`. It must report that the database schema is up to date, with no
   failed and no pending migration.

3. **The append-only triggers are present and enabled.** Run as `cctv_migrator`:

   ```sql
   SELECT c.relname AS table_name, t.tgname AS trigger_name, t.tgenabled
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal
    ORDER BY 1;
   ```

   Expected: exactly `audit_logs` / `audit_logs_append_only` and `attendance_events` /
   `attendance_events_append_only`, both with `tgenabled = O`.

4. **The runtime role is still least-privileged.** Run
   `deploy/sql/verify-least-privilege.sql` as `cctv_app` against the restored database
   ([DEPLOYMENT.md](DEPLOYMENT.md), section 4.4, with the restored database name). It also
   re-checks the triggers and must end with `least-privilege verification passed`.

5. **Sign-in works, and the encryption keys match.** With the API pointed at the restored
   database:
   - the readiness endpoint reports `"database":"ok"`;
   - a user **with MFA enabled** can sign in (this proves that the key for
     `users.mfa_secret_encrypted` is the right one);
   - with streaming enabled, a camera with stored credentials becomes `ONLINE` or can be tested
     with "test connection" (this proves that the key for `camera_secrets` is the right one).

   To see which key versions the restored data needs:

   ```sql
   SELECT key_version, count(*) FROM camera_secrets GROUP BY 1 ORDER BY 1;
   SELECT substring(mfa_secret_encrypted from '^v[0-9]+') AS key_version, count(*)
     FROM users WHERE mfa_secret_encrypted IS NOT NULL GROUP BY 1 ORDER BY 1;
   ```

   Every version listed must be configured as `ENCRYPTION_KEY_V<n>`.

## 6. What is not provided

- Any automated backup: no script, no schedule, no backup container.
- Encryption of backup files and their copy to off-host storage.
- Point-in-time recovery with the bundled PostgreSQL (no WAL archiving).
- Monitoring and alerting of backup success.
- Agreed recovery objectives (RPO and RTO).
- A completed restore drill.
- A tool that enforces audit-log retention or deletes personal data from backups.
