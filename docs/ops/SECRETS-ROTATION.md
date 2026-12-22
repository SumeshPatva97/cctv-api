# Secrets rotation

This document lists every secret of the production stack, says what happens to users when it is
rotated, and gives the procedure.

> **Status of this procedure: written from the configuration and the source code, not yet
> rehearsed.** No secret of this system has ever been rotated, and nothing under `deploy/` has
> been executed on the development machine (there is no Docker on it). The effects described
> below were derived by reading the code that uses each secret (`src/config/env.ts`,
> `src/common/auth/tokens.ts`, `src/common/crypto/secret-box.ts`,
> `src/integrations/streaming/runtime.ts`). Rehearse each rotation on a non-production stack
> before you need it in an emergency.

The commands use the shorthand `C` defined in [DEPLOYMENT.md](DEPLOYMENT.md), section 3.3, and
are run from the `deploy/` directory.

## 1. Overview

| Secret                                                    | Used for                                                                                     | Effect of rotating it                                                                         | Section |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------- |
| `AUTH_ACCESS_SECRET`                                      | Signs the access token (15 minutes), the MFA step token (5 minutes) and the CSRF token       | Every access token and CSRF token becomes invalid. Login sessions are **not** ended.          | 3.1     |
| `AUTH_REFRESH_SECRET`                                     | Key of the refresh-token hashes stored in the `sessions` table                               | **Every login session ends** within 15 minutes. Everybody signs in again.                     | 3.2     |
| `MEDIAMTX_AUTH_SHARED_SECRET`                             | Media gateway to API (authorization hook) and, derived from it, API to gateway (Control API) | API and gateway restart. Every live view is cut and must be reopened.                         | 3.4     |
| `CCTV_APP_DB_PASSWORD` in `DATABASE_URL`                  | The running API's database login                                                             | API restart (short interruption).                                                             | 4.1     |
| `CCTV_MIGRATOR_DB_PASSWORD` in `MIGRATE_DATABASE_URL`     | The release step's database login                                                            | None for users.                                                                               | 4.1     |
| `POSTGRES_ADMIN_PASSWORD`                                 | Bundled PostgreSQL only: the superuser `cctv_admin`                                          | None for users.                                                                               | 4.2     |
| `REDIS_PASSWORD`                                          | Redis inside the stack                                                                       | Redis and API restart. Rate-limit counters start again from zero.                             | 4.3     |
| `ENCRYPTION_KEY_V<n>` and `ENCRYPTION_ACTIVE_KEY_VERSION` | Encrypt camera credentials and TOTP secrets in the database                                  | New data uses the new key. **Existing rows are not re-encrypted; there is no tool for that.** | 5       |
| Bootstrap administrator password                          | First sign-in of the first administrator                                                     | Not a stack secret. Replaced at first sign-in.                                                | 6       |
| TLS private key                                           | The certificate of the three public hosts                                                    | Proxy restart.                                                                                | 7       |

When to rotate: immediately when a secret may have been exposed (see "Leaked secret" in
[INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)), when somebody who knew it leaves, and on the
schedule of your organization. The repository defines no rotation schedule.

## 2. General procedure

Every secret is a line in `deploy/.env.production`. The pattern is always the same:

1. Generate the new value on a trusted machine (commands in
   [DEPLOYMENT.md](DEPLOYMENT.md), section 3.1) and store it in the secrets manager first.
2. Keep a copy of the current `.env.production` so that you can go back.
3. Edit `.env.production`.
4. Validate and apply. Compose recreates only the containers whose configuration changed:

   ```bash
   $C config -q
   $C up -d --wait --wait-timeout 180
   $C ps -a
   ```

5. Verify with the checklist of [DEPLOYMENT.md](DEPLOYMENT.md), section 7.
6. Record the rotation (what, when, who, why). Rotations are not written to the application's
   audit log.

Recreating the `api` container always causes a short interruption: the proxy answers
`503 SERVICE_UNAVAILABLE`, realtime connections and live views drop and reconnect. If the API
does not come back, its log names the reason in a message starting with
`Invalid environment configuration:` (for example a secret shorter than 32 characters).

## 3. Application secrets

### 3.1 `AUTH_ACCESS_SECRET`

**Effect.** All access tokens (cookie `cctv_at`) and CSRF tokens (cookie `cctv_csrf`) issued
before the change stop verifying. Login sessions live in the database and are tied to the
refresh token, which uses the other secret, so sessions survive. The web application is built
to recover by itself: on `403 CSRF_FAILED` it fetches a new CSRF token, and on
`401 UNAUTHENTICATED` it refreshes the session once. This recovery has not been tested against
a rotated secret; in the worst case users reload the page. Anyone who is between the password
step and the MFA step of a sign-in has to start again.

Rotating only this secret does **not** remove an attacker who holds a refresh token.

**Procedure.** General procedure (section 2) with a new `AUTH_ACCESS_SECRET`. It must be at
least 32 characters and different from `AUTH_REFRESH_SECRET`.

### 3.2 `AUTH_REFRESH_SECRET`

**Effect.** The API stores only a keyed hash of each refresh token. With a new key no stored
hash matches, so no session can be refreshed. Each session dies when its current access token
expires, at most 15 minutes later. Everybody must sign in again with password and MFA. The rows
in the `sessions` table are left as they are (not marked revoked) and are removed by the hourly
maintenance job 30 days after they expire.

**Procedure.** General procedure with a new `AUTH_REFRESH_SECRET`. Announce it: all users are
signed out.

### 3.3 Signing everybody out at once

There is no endpoint that revokes all sessions of an organization. Sessions can be revoked per
user (`POST /api/v1/users/:userId/revoke-sessions`). To end **every** session immediately,
rotate `AUTH_ACCESS_SECRET` and `AUTH_REFRESH_SECRET` in the same change: access tokens stop
working at once and nothing can be refreshed.

Live views that were already authorized continue until their stream session expires
(`STREAM_SESSION_TTL_SECONDS`, 300 seconds by default) but cannot be renewed. To cut them at
once as well, restart the gateway: `$C restart mediamtx`.

### 3.4 `MEDIAMTX_AUTH_SHARED_SECRET`

**How it is used.** The gateway calls the API's internal authorization hook with the user name
`mediamtx` and this secret (it is part of `MTX_AUTHHTTPADDRESS` in the compose file). The API
uses the same secret to derive the password with which it calls the gateway's Control API.
Both containers read the same variable, so they always change together.

**Effect.** The `api` and `mediamtx` containers are recreated. Every live view is cut. The
gateway keeps camera paths in memory only, so it starts empty; the API re-creates the paths
within about 30 seconds. Viewers reopen their tiles. Attendance is interrupted only for the
moment of the API restart.

**Procedure.** General procedure with a new `MEDIAMTX_AUTH_SHARED_SECRET`. The value must be
URL-safe (it travels in the user-info part of a URL) and at least 32 characters. Afterwards
check that readiness reports `"streaming":"ok"` and open one camera.

## 4. Infrastructure passwords

### 4.1 Database role passwords (`cctv_app`, `cctv_migrator`)

**Effect.** PostgreSQL does not close connections that are already open when a password
changes, but every new connection with the old password fails. Change the password and restart
the API directly one after the other. The migrator role has no running consumer.

`deploy/sql/roles.sql` is idempotent and sets **both** passwords every time it runs. Export
both variables: the new value for the role you rotate and the current value for the other (or
rotate both).

**Managed PostgreSQL** (from the repository root, with `psql` 15 or newer):

```bash
export CCTV_MIGRATOR_DB_PASSWORD='<new or current value>'
export CCTV_APP_DB_PASSWORD='<new or current value>'
psql "postgresql://<admin>@<db-host>:5432/cctv_crm" -v ON_ERROR_STOP=1 -f deploy/sql/roles.sql
unset CCTV_MIGRATOR_DB_PASSWORD CCTV_APP_DB_PASSWORD
```

**Bundled PostgreSQL** (from `deploy/`). The new values must be passed explicitly, because the
container's own environment still holds the old ones:

```bash
$C exec -T -e PGPASSWORD='<POSTGRES_ADMIN_PASSWORD>' \
  -e CCTV_MIGRATOR_DB_PASSWORD='<new or current value>' \
  -e CCTV_APP_DB_PASSWORD='<new or current value>' postgres \
  psql -h 127.0.0.1 -U cctv_admin -d cctv_crm -v ON_ERROR_STOP=1 \
  -f /docker-entrypoint-initdb.d/10-roles.sql
```

Then, in both cases:

1. Put the new password into `DATABASE_URL` and/or `MIGRATE_DATABASE_URL` in `.env.production`
   (and into `CCTV_APP_DB_PASSWORD` / `CCTV_MIGRATOR_DB_PASSWORD` with the bundled PostgreSQL,
   so that the file stays consistent).
2. Apply with the general procedure. With the bundled PostgreSQL the `postgres` container is
   recreated too, because its environment changed; the data volume is kept and `roles.sql` is
   not executed again by the container.
3. Verify the application role: readiness reports `"database":"ok"`.
4. Verify the migrator role: `$C --profile release run --rm migrate`. With no pending migration
   this only re-applies the table privileges and prints the migration status.

If the cluster logs DDL statements (`log_statement` is `ddl` or `all`) the new passwords reach
the server log; on such clusters set them with `\password` in `psql` instead of `roles.sql`.

### 4.2 `POSTGRES_ADMIN_PASSWORD` (bundled PostgreSQL only)

The variable is read by the PostgreSQL image only when the data volume is first initialised.
**Changing it in `.env.production` does not change the password of `cctv_admin`.** Change the
password in the database first, interactively, then update the file so that it stays true:

```bash
$C exec -e PGPASSWORD='<current POSTGRES_ADMIN_PASSWORD>' postgres \
  psql -h 127.0.0.1 -U cctv_admin -d cctv_crm
# at the psql prompt:  \password cctv_admin
```

### 4.3 `REDIS_PASSWORD`

**Effect.** The `redis` and `api` containers are recreated. Redis has no persistence, so the
rate-limit counters, the failure counters of sign-in attempts for unknown e-mail addresses and
the single-use markers of MFA codes are forgotten. Nothing else is stored there.

**Procedure.** General procedure with a new URL-safe `REDIS_PASSWORD`. Afterwards readiness must
report `"redis":"ok"`.

## 5. Encryption keys (`ENCRYPTION_KEY_V<n>`, `ENCRYPTION_ACTIVE_KEY_VERSION`)

### 5.1 How key versions work

- The API encrypts two things with AES-256-GCM before storing them: camera connection secrets
  (`camera_secrets.encrypted_config`, with the key version in `camera_secrets.key_version`) and
  TOTP secrets (`users.mfa_secret_encrypted`, stored as `v<n>:<ciphertext>`).
- At start the API reads **every** environment variable named `ENCRYPTION_KEY_V<n>` (n ≥ 1)
  that is not empty. Each must be the base64 form of exactly 32 bytes.
- New data is encrypted with the version in `ENCRYPTION_ACTIVE_KEY_VERSION`. When that variable
  is empty, the highest configured version is used.
- A row is decrypted with the version stored next to it. Older versions therefore stay readable
  for as long as their key remains configured.
- The API refuses to start when the active version has no key. It does **not** check at start
  that every version used by existing rows is configured. A missing old key is discovered only
  when a row needs it: that camera can no longer be provisioned, tested or viewed, and that
  user can no longer complete MFA.
- `deploy/docker-compose.prod.yml` passes only `ENCRYPTION_KEY_V1`, `ENCRYPTION_KEY_V2` and
  `ENCRYPTION_KEY_V3` to the API. A fourth version needs an additional line in that file
  (a change to the repository), otherwise the variable never reaches the container.

### 5.2 Re-encryption of stored secrets is not provided

**There is no tool, job, script or endpoint that re-encrypts existing rows with a new key.**
The code contains a helper that tells whether a row uses an old version
(`secretBox.needsRotation` in `src/common/crypto/secret-box.ts`), but nothing calls it.

A stored secret is written again, and thereby encrypted with the active key, only in these
cases:

- **Camera:** when the stream path, the user name or the password is changed to a **different**
  value through `PATCH /api/v1/cameras/:cameraId`. Sending the same values again does not
  rewrite the row.
- **TOTP secret:** when the user enrols again, after an administrator has reset the user's MFA
  (`POST /api/v1/users/:userId/reset-mfa`) or the user has disabled and set up MFA again.

Consequences:

- Adding a new key version protects only data written from then on.
- An old key version can be removed only when no row uses it any more, and the only way to get
  there is to re-enter every camera credential and re-enrol every MFA user.
- After a suspected key compromise, re-encrypting would not help anyway: whoever has the old
  key and a copy of the database has already read the camera passwords and TOTP secrets. The
  secrets themselves must be replaced (section 5.4).

### 5.3 Introducing a new key version (routine)

1. Generate a key (`openssl rand -base64 32`) and store it in the secrets manager under the
   next version number. Never reuse a version number for a different key.
2. In `.env.production` set `ENCRYPTION_KEY_V2=<new key>` and **keep `ENCRYPTION_KEY_V1`**.
   Set `ENCRYPTION_ACTIVE_KEY_VERSION=2` (or leave it empty: the highest version is used).
3. Apply with the general procedure (section 2). The API restarts once.
4. Verify that old data is still readable: a user with MFA signs in; an existing camera with
   credentials passes "test connection".
5. Verify that new data uses the new version (run as `cctv_migrator` or an administrator):

   ```sql
   SELECT key_version, count(*) FROM camera_secrets GROUP BY 1 ORDER BY 1;
   SELECT substring(mfa_secret_encrypted from '^v[0-9]+') AS key_version, count(*)
     FROM users WHERE mfa_secret_encrypted IS NOT NULL GROUP BY 1 ORDER BY 1;
   ```

6. Keep version 1 configured. It may be removed only when both queries show no row for it
   **and** no backup that you still intend to restore contains rows encrypted with it.

To go back, set `ENCRYPTION_ACTIVE_KEY_VERSION=1` and apply; both keys are configured, so
nothing is lost.

### 5.4 After a suspected compromise of an encryption key

1. Introduce a new key version (section 5.3).
2. For **every camera with stored credentials**: change the password on the device, then store
   the new password in the application (`PATCH /api/v1/cameras/:cameraId` with `password`, or
   the camera form in the web application). This replaces the exposed secret and writes the row
   with the new key. Connection changes are limited to 10 per minute per user.
3. For **every user with MFA enabled**: reset MFA (`POST /api/v1/users/:userId/reset-mfa`, or
   the Users screen). The user enrols again at the next sign-in when the organization enforces
   MFA for the user's role; other users must be asked to enrol again. An administrator cannot
   reset their own MFA this way (the API answers `409`); another administrator must do it, or
   the administrator disables and sets up MFA again in the account security screen.
4. Run the two queries of section 5.3 until the old version has no rows.
5. Remove the old `ENCRYPTION_KEY_V<n>` from `.env.production` and apply.
6. Keep the old key in the secrets manager, marked as compromised, for as long as you keep
   backups that were encrypted with it; or destroy those backups.

## 6. Bootstrap administrator password

`BOOTSTRAP_ADMIN_PASSWORD` is used once, on the command line of the bootstrap step
([DEPLOYMENT.md](DEPLOYMENT.md), section 4.5). The running stack never reads it, and the
account is created with "must change password", so the value stops being valid at the first
sign-in.

- It cannot be rotated by running the bootstrap again: an existing account is never changed
  from the environment.
- To change the administrator's password later, use the application like any other user
  (`POST /api/v1/auth/change-password`; this also signs out the user's other sessions), or have
  another administrator reset it (`POST /api/v1/users/:userId/reset-password` with
  `{ "newPassword": "…" }`; this sets "must change password" and revokes the user's sessions).
  Resetting your own password through that endpoint is refused with `409`.
- If the one-time password was exposed before the first sign-in, sign in and change it
  immediately. If somebody else may have signed in first, treat it as an account compromise
  ([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)).
- Do not store the `BOOTSTRAP_*` variables in `.env.production`.

## 7. TLS private key

Obtain a new certificate with a new private key, replace `fullchain.pem` and `privkey.pem` in
`TLS_CERT_DIR` (readable by uid 101), and restart the proxy: `$C restart proxy`. Revoke the old
certificate with the issuing authority if the key was exposed. Issuance is not provided by this
repository ([DEPLOYMENT.md](DEPLOYMENT.md), section 2.4).

## 8. What is not provided

- A tool to re-encrypt stored camera secrets and TOTP secrets with a new key (section 5.2).
- A start-up check that every key version referenced by stored rows is configured.
- An endpoint to revoke all sessions of an organization at once (section 3.3 is the substitute).
- A rotation schedule, reminders, or any automation of the procedures above.
- Integration with a secrets manager: the stack reads a plain file, `deploy/.env.production`.
- A password change for database roles without restarting the API.
