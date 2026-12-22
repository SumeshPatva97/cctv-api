# Rollback

This document says how to go back to the previous version after a bad release, what can and
cannot be undone in the database, and when to decide.

> **Status of this procedure: written from the configuration, not yet rehearsed.**
> Nothing under `deploy/` has been executed on the development machine (there is no Docker on
> it), no release has ever been deployed, and therefore no rollback has ever been performed.
> The repository contains exactly one migration (the initial schema), so no upgrade migration
> has ever been applied to a database with data, and the "previous image against the new
> schema" situation described below has never occurred.

The commands use the shorthand `C` defined in [DEPLOYMENT.md](DEPLOYMENT.md), section 3.3, and
are run from the `deploy/` directory.

## 1. Principles

1. **The application is rolled back by image tag.** Every release is an immutable image
   (`API_IMAGE`, `WEB_IMAGE`). Going back means starting the previous image.
2. **The database only moves forward.** There are no "down" migrations: Prisma Migrate does not
   generate them and none are written by hand. A migration is undone by a new migration (a
   forward fix) or, when that is impossible, by restoring a backup.
3. **Migrations must be backward compatible with the previous application version**, so that
   rule 1 works without touching the database: add first, remove in a later release.
4. **Order:** the web application is released after the API it depends on and rolled back
   before it.
5. **A rollback is a deployment.** Take the same care: export logs first, verify afterwards.

## 2. What you need before every release

Without these a rollback is guesswork. Record them as step 2 and 3 of the upgrade procedure
([DEPLOYMENT.md](DEPLOYMENT.md), section 6).

- The previous values of `API_IMAGE` and `WEB_IMAGE`, preferably as digests. **A deployment
  history is not provided**: nothing in the repository records what was deployed when. Keep the
  record yourself (for example the previous `.env.production` in the secrets manager's history).
  `$C images` shows what is running now.
- A copy of the previous `.env.production`.
- The pre-release database dump ([BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 3).
- The repository checkout of the previous version (the nginx templates and the MediaMTX
  configuration are mounted from the checkout, not from the image).

## 3. Application rollback (previous image tag)

Use this when the new version misbehaves and the database is intact.

1. Export the logs of the failing version; recreating a container discards its log:

   ```bash
   $C logs --no-color --timestamps api > api-failed-release.log
   $C logs --no-color --timestamps proxy > proxy-failed-release.log
   ```

2. If the web application was also released, roll it back first: set the previous `WEB_IMAGE`
   in `.env.production`.
3. Set the previous `API_IMAGE` in `.env.production`.
4. If the release changed files under `deploy/` or `docker/mediamtx/`, check out the previous
   version of the repository on the host.
5. Apply and wait for health:

   ```bash
   $C config -q
   $C pull
   $C up -d --wait --wait-timeout 180
   $C ps -a
   ```

6. **Do not run the `migrate` service during a rollback.** Running the release step of an older
   image against a database that a newer image has already migrated has not been tested, and
   there is nothing for it to do: the schema stays at the newer version (principle 2).
7. Run the verification checklist ([DEPLOYMENT.md](DEPLOYMENT.md), section 7).

Effects on users: the API restarts once (a short `503 SERVICE_UNAVAILABLE`, live views and
realtime connections drop and reconnect). Login sessions survive, because they are stored in
the database and the secrets did not change.

If the new version does not start at all (the `api` container restarts in a loop), read its log
first: a line starting with `Invalid environment configuration:` lists every configuration
problem, and that is fixed in `.env.production`, not by a rollback.

## 4. Database rollback policy

### 4.1 Forward-only migrations

- The release step (`$C --profile release run --rm migrate`) applies pending migrations as the
  role `cctv_migrator` and then re-applies the table privileges. It is never run automatically.
- `cctv_migrator` waits at most 15 seconds for a table lock (`deploy/sql/roles.sql`). A
  migration that cannot get its lock fails instead of queueing every API request behind it.
  Nothing has changed in that case: run the release step again at a quieter moment.
- When a migration fails half-way, Prisma records it as failed in the table
  `_prisma_migrations` and refuses to apply further migrations until the failure is resolved.
  **A procedure for this is not provided and has never been needed.** Do not start the new API
  version. Read the error, keep the output, and involve a developer: the fix is either a
  corrected migration in a new release, or marking the failed migration as rolled back with the
  Prisma CLI contained in the API image (`prisma migrate resolve`), after confirming what the
  failed migration did and did not change. If the state of the schema is unclear, restore the
  pre-release dump.
- Never edit the schema by hand and never run `prisma db push` against a real database. The
  hand-written constraints and the append-only triggers are part of the migration files only
  (`docs/DATABASE-CONSTRAINTS.md`).

### 4.2 Fixing forward

Prefer a new release that corrects the problem whenever the database is consistent and the
application can run, even degraded. A forward fix loses no data.

### 4.3 Restore from backup: when a migration cannot be undone

Some migrations destroy information: dropping a column or a table, changing a type with loss,
rewriting data in place. If such a migration has run and the release must be withdrawn, the
previous application version cannot work with the new schema and no forward fix can bring the
data back. The only remaining path is:

1. Stop the API (`$C stop api`).
2. Restore the **pre-release dump** into a new database
   ([BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 5.1), using the **previous** API image for
   the privilege step.
3. Point the previous application version at the restored database and start it.

Everything written between the dump and the restore is lost: attendance events, corrections and
audit rows of that period. This is the reason for the rule that destructive changes are
released only after a version that no longer uses the old shape has been in service, and for
taking the dump immediately before the release step, not hours earlier.

The two append-only tables (`audit_logs`, `attendance_events`) deserve special care: a
migration that rewrites or removes their rows destroys the audit trail. Treat any migration
that touches them as destructive.

## 5. Decision table

| Situation after a release                                        | Database changed by the release?          | Action                                                                                                                                 |
| ---------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| The release step failed on a lock timeout                        | No                                        | Run the release step again. No rollback.                                                                                               |
| The release step failed with another error                       | Unknown                                   | Do not start the new API. Keep the old version running. Section 4.1.                                                                   |
| The new API does not start: `Invalid environment configuration`  | Possibly (migration already applied)      | Fix `.env.production` and start again. If that takes too long, application rollback (section 3).                                       |
| The new API starts but errors rise, or sign-in or check-in fails | No, or only backward-compatible additions | Application rollback (section 3). Leave the schema as it is. Fix forward in the next release.                                          |
| Only the web application is broken                               | No                                        | Roll back `WEB_IMAGE` only.                                                                                                            |
| Only live view is broken; attendance works                       | No                                        | Not an emergency: attendance never depends on streaming. Consider `STREAMING_ENABLED=false` and fix forward, or application rollback.  |
| The previous API version fails against the new schema            | Yes, not backward compatible              | Fix forward if a fix is minutes away; otherwise restore the pre-release dump (section 4.3) and accept the data loss.                   |
| The migration corrupted or deleted data                          | Yes, destructive                          | Stop the API at once. Restore the pre-release dump (section 4.3). Treat as an incident ([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)). |
| A configuration or secret change (no new image) broke the stack  | No                                        | Put back the previous `.env.production` and `$C up -d --wait --wait-timeout 180`.                                                      |

## 6. Rollback triggers

Decide **before** the release who may order a rollback and how long you observe. During the
observation window (at least 15 minutes after the stack is healthy), roll back when any of the
following is true and is not explained by a configuration mistake that can be corrected within
minutes:

- The `api` container does not become healthy within the wait timeout, or restarts repeatedly.
- `/health/ready` answers `503` (database unreachable) for more than 2 minutes after start.
- Sign-in fails for a correct account.
- A check-in or check-out fails for a correctly set up employee, or attendance totals are
  visibly wrong. Attendance is the function that must not be degraded.
- The share of `5xx` responses on the API host stays above 2 % for 5 minutes (thresholds:
  [MONITORING.md](MONITORING.md), section 5).
- Log lines with `"level":"fatal"`, or the same `"level":"error"` repeating for every request.
- A security control regressed: an endpoint answers without authentication,
  `/internal/` or `/health/ready` became publicly reachable, cookies lost `Secure` or `HttpOnly`,
  or `deploy/sql/verify-least-privilege.sql` fails.
- Any sign that data is being written wrongly. In that case stop the API first
  (`$C stop api`) and decide afterwards: every minute adds rows that a restore will lose or
  that a correction must repair.

Streaming problems alone are a trigger only if live view is contractually critical for you;
the system is designed so that attendance continues without the media gateway.

## 7. After a rollback

- Run the verification checklist ([DEPLOYMENT.md](DEPLOYMENT.md), section 7).
- Record what was rolled back, when, by whom, and the image references before and after.
- Keep the exported logs and the pre-release dump until the cause is understood.
- Write the post-incident review ([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md), section 6).
