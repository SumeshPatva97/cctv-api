# Incident response

This document defines severity levels, what to do in the first 15 minutes, and playbooks for
the incidents this system is most likely to have.

> **Status: written from the configuration and the source code, not yet rehearsed.**
> No incident has been handled with these playbooks and no exercise has been run. Nothing under
> `deploy/` has been executed on the development machine (there is no Docker on it). The API
> endpoints named below exist and are covered by the automated tests of this repository; the
> operational steps around them (stopping containers, exporting logs, restoring) have never
> been performed on a deployed stack. An on-call rota, a contact list and a communication
> channel are **not provided**; fill in section 7 before go-live.

The commands use the shorthand `C` defined in [DEPLOYMENT.md](DEPLOYMENT.md), section 3.3, and
are run from the `deploy/` directory.

## 1. Severity levels

| Level | Definition                                                                                                         | Examples in this system                                                                                                                                                                                                                   | Response                                                  |
| ----- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| SEV 1 | Confirmed or probable breach of confidentiality or integrity, or a total outage of attendance during working hours | An administrator account is compromised. An encryption key, `.env.production` or a database copy has leaked. A camera stream was viewed by somebody without authorization. Audit or attendance history was altered. The database is down. | Immediately, all hands, until contained                   |
| SEV 2 | Major function lost or security control degraded, no confirmed breach                                              | Nobody can sign in. The API is down but data is intact. A non-administrator account is compromised. Redis is down for a long time (API rate limits fail open). The certificate has expired.                                               | Immediately during working hours; within 1 hour otherwise |
| SEV 3 | Partial loss with a workaround                                                                                     | The media gateway is down (no live view; attendance works). Several cameras are offline. A release was rolled back. Backups failed last night.                                                                                            | Same working day                                          |
| SEV 4 | Minor or cosmetic; a request, not an emergency                                                                     | One camera offline. One user locked out for 15 minutes. A data-correction request.                                                                                                                                                        | Normal queue                                              |

When in doubt, choose the higher level and lower it later. Anything involving video of people
or employee records is at least SEV 2 until proven harmless.

## 2. The first 15 minutes

1. **Name one incident lead.** One person decides; everybody else reports to that person.
2. **Start a timeline** (time in UTC, what was seen, what was done, by whom). Every later step
   depends on it.
3. **Classify** with section 1.
4. **Preserve evidence before you change anything** (section 5). In particular, export the
   container logs before restarting or recreating a container: recreating deletes them.
5. **Contain** with the smallest action that stops the damage. The playbooks list the actions
   from narrow to broad. Stopping one user or one camera is better than stopping the stack.
6. **Check the two facts that bound most incidents here:**
   - Is attendance working? (`curl -fsS https://api.example.com/health/live`, then the
     readiness probe of [MONITORING.md](MONITORING.md), section 1.3.)
   - Is the audit log intact? (It is append-only; see section 5.)
7. **Communicate:** tell the people named in section 7 what is known, what is not, and when the
   next update comes. Do not speculate about the cause.
8. Do **not** delete data, restore a backup, rotate encryption keys or disable the append-only
   protections in the first 15 minutes. Each of them destroys evidence or is irreversible.

### 2.1 Calling the administration endpoints

Every action in the playbooks is available in the web application to an administrator (the
Users screen offers "revoke sessions", "reset MFA" and "reset password"; the camera screens
offer disable and assignments). Use the web application when it works.

From a shell the same calls need the session cookies and the CSRF token. The first two requests
below are exactly what the CI smoke test does; the MFA step follows the API contract
(`docs/API-CONTRACT.md`, section 2):

```bash
API=https://api.example.com/api/v1
ORIGIN=https://app.example.com
JAR=$(mktemp)
CSRF=$(curl -sS -c "$JAR" -H "Origin: $ORIGIN" "$API/auth/csrf" \
  | sed -n 's/.*"csrfToken":"\([^"]*\)".*/\1/p')
call() {  # call METHOD PATH [JSON-BODY]
  curl -sS -b "$JAR" -c "$JAR" -X "$1" -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
    -H "X-CSRF-Token: $CSRF" ${3:+-d "$3"} "$API$2"; echo
}

call POST /auth/login '{"email":"admin@example.com","password":"<password>"}'
# With MFA the answer is {"data":{"mfaRequired":true,"mfaToken":"…"}}; complete the sign-in:
call POST /auth/mfa/verify '{"mfaToken":"<mfaToken>","code":"<6-digit code>"}'

call GET '/users?q=someone@example.com'      # find a user id
# … the calls of the playbook …
call POST /auth/logout
rm -f "$JAR"
```

The acting account needs the permission named in each step, organization-wide. An account can
only manage users whose permissions do not exceed its own.

## 3. Playbooks

### 3.1 Suspected account compromise

Signs: sign-ins from unknown addresses (`auth.login_succeeded` rows with an unexpected
`ipAddress`), `auth.refresh_reuse_detected`, repeated `auth.account_locked`, actions the user
denies, MFA unexpectedly disabled (`auth.mfa_disabled`).

1. **Find the user id** (Users screen, or `GET /api/v1/users?q=<e-mail>`; permission `users:read`).
2. **End every session of the user now** (permission `users:manage`):

   ```bash
   call POST /users/<userId>/revoke-sessions
   ```

   Answer `204`. The user's login sessions are rejected from the next request
   (`401 SESSION_REVOKED`), the realtime connections are closed and the user's live views are
   cut. Nothing is cached, so this takes effect immediately.

3. **If the account must stay closed during the investigation, disable it:**

   ```bash
   call PATCH /users/<userId> '{"status":"DISABLED"}'
   ```

   This also revokes the sessions. Sign-in then answers `401 INVALID_CREDENTIALS`. You cannot
   disable your own account, and the API refuses to leave the organization without an active
   super administrator (`409`).

4. **Reset the credentials** before the user returns:

   ```bash
   call POST /users/<userId>/reset-password '{"newPassword":"<new one-time password>"}'
   call POST /users/<userId>/reset-mfa
   ```

   The password reset sets "must change password" and revokes the sessions. Reset MFA whenever
   the authenticator device may be in the wrong hands or MFA was changed by the attacker.
   **Do both together:** after an MFA reset, whoever signs in next with the password enrols the
   new authenticator. Hand the one-time password to the real user over a channel you trust.
   Neither endpoint can be used on your own account (`409`); another administrator must act.

5. **Review what the account is allowed to do** and remove role grants that are not needed
   (`PATCH /api/v1/users/<userId>` with `roles`; changing grants revokes the sessions).
6. **Investigate** in the audit log (permission `audit:read`):

   ```bash
   call GET '/audit-logs?actorUserId=<userId>&from=2026-12-01&to=2026-12-22&pageSize=100'
   ```

   Look for: `auth.login_succeeded` (address and time), `auth.password_changed`,
   `auth.mfa_setup_started`, `auth.mfa_enabled`, `auth.mfa_disabled`, `camera.stream_started`
   (which cameras were watched), `report.exported` (which data left the system),
   `attendance.adjusted` and `correction.approved` (which records were changed), and for
   administrators also `user.created`, `user.roles_changed`, `user.password_reset`,
   `user.mfa_reset`, `role.created`, `role.updated`, `camera.created`,
   `camera.assignments_changed`, `organization.updated`.
   The `sessions` table shows the address and browser of every session of the user; rows of
   dead sessions are kept for 30 days.

7. **If the account was an administrator**, assume that everything an administrator can do was
   done: check new users and roles, undo wrong grants, review attendance adjustments
   (playbook 3.6), and review exports. The API never returns camera passwords, encryption keys
   or other secrets, so an application-level compromise does not by itself require rotating
   the stack secrets. Rotate them if there is any sign of access to the host, the database or
   `.env.production` (playbook 3.2).
8. Classify: an administrator account is SEV 1; any other account is SEV 2.

An account that is merely locked (5 wrong passwords) unlocks by itself after 15 minutes. A
lockout is not a compromise, but many lockouts at once are an attack signal
([MONITORING.md](MONITORING.md), section 4).

### 3.2 Leaked secret

Applies when a value from `deploy/.env.production` (or the whole file) may have been seen by
somebody who should not have it: committed to a repository, pasted into a chat or ticket, found
in a log, on a lost laptop, on a decommissioned host.

1. **Assume it is used.** Removing the text from where it leaked does not undo the leak. A
   value that was pushed to a repository stays exposed even after the commit is removed.
2. **Rotate it** with the procedure in [SECRETS-ROTATION.md](SECRETS-ROTATION.md):

   | Leaked value                                        | What an attacker could do with it                                                                                                                 | Rotate                                                                                                                                                     |
   | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `AUTH_ACCESS_SECRET` or `AUTH_REFRESH_SECRET`       | Forge or keep alive application sessions                                                                                                          | **Both together** (section 3.3 there). Everybody is signed out.                                                                                            |
   | `CCTV_APP_DB_PASSWORD`, `DATABASE_URL`              | Read and change business data if the database is reachable from the attacker's network (not the audit trail: the role cannot change or delete it) | Section 4.1 there. Check who can reach the database port.                                                                                                  |
   | `CCTV_MIGRATOR_DB_PASSWORD`, `MIGRATE_DATABASE_URL` | Everything in the database, including removing the append-only protections                                                                        | Section 4.1 there, at once. Then run `deploy/sql/verify-least-privilege.sql` and the trigger query of [BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 5.3. |
   | `ENCRYPTION_KEY_V<n>`                               | Together with a copy of the database: read camera passwords and TOTP secrets                                                                      | Section 5.4 there. Camera passwords must be changed on the devices; MFA must be re-enrolled.                                                               |
   | `MEDIAMTX_AUTH_SHARED_SECRET`                       | From inside the private Docker network: control the media gateway                                                                                 | Section 3.4 there. Live views are cut.                                                                                                                     |
   | `REDIS_PASSWORD`                                    | From inside the private Docker network: reset rate-limit counters                                                                                 | Section 4.3 there.                                                                                                                                         |
   | TLS private key                                     | Impersonate the three hosts                                                                                                                       | Section 7 there, and revoke the certificate.                                                                                                               |
   | The whole `.env.production`                         | All of the above                                                                                                                                  | Everything, in this order: database passwords, both `AUTH_*` secrets, gateway secret, Redis password, then the encryption key procedure.                   |

3. **Find out how it leaked and since when.** The CI job "Secret scan" runs gitleaks over the
   full history of the repository on every push; check its result. Search logs and tickets.
4. **Look for use:** audit log rows and sessions from unknown addresses since the earliest
   possible leak date; database connections from unknown hosts (provider logs).
5. Record the rotation. Classify as SEV 1 for the database passwords, the encryption keys and
   the whole file; SEV 2 otherwise.

### 3.3 Camera stream exposure concern

Applies when somebody may have watched a camera without being entitled to, a stream token or a
viewing device may be in the wrong hands, or a camera shows something it must not show.

**Facts that bound the damage:**

- **Nothing is recorded.** There is no stored video in this system. Exposure is limited to what
  was watched live while a stream session was valid.
- Every stream session is written to the audit log when it is issued: action
  `camera.stream_started`, with the user, the camera, the time, the client address and the
  session id (`metadata.streamSessionId`). A viewer who keeps watching requests a new session
  about every 5 minutes, so the rows also show for how long somebody watched.
- A stream token is valid for one camera and for `STREAM_SESSION_TTL_SECONDS` (300 seconds by
  default). The gateway closes the viewer itself at the expiry time.
- The API never returns camera addresses, user names or passwords.

**Containment, from narrow to broad.** Each step is immediate.

1. **End one stream session** (the viewer is disconnected at the gateway; the session's owner,
   or anyone with `cameras:manage` for that camera, may do it):

   ```bash
   call GET '/audit-logs?action=camera.stream_started&entityId=<cameraId>&pageSize=100'
   call DELETE /stream-sessions/<streamSessionId>
   ```

2. **Stop one user from viewing:** end the user's sessions (`POST /users/<userId>/revoke-sessions`),
   remove the user from the camera's assignments
   (`PUT /api/v1/cameras/<cameraId>/assignments` with the remaining `{"userIds":[…]}`; the
   sessions of removed users are revoked), change the user's roles, or disable the user. Each
   of these cuts the user's live views.
3. **Disable the camera** (permission `cameras:manage`). The camera's path is removed from the
   gateway, every viewer of that camera is dropped at once, and no new session can be issued
   until it is enabled again:

   ```bash
   call PATCH /cameras/<cameraId> '{"status":"DISABLED"}'
   # later, to enable it again:
   call PATCH /cameras/<cameraId> '{"status":"PENDING"}'
   ```

   `DELETE /api/v1/cameras/<cameraId>` removes the camera from the application for good (the
   row is kept, marked deleted).

4. **Stop all live view** for the whole installation:

   ```bash
   $C stop mediamtx
   ```

   Every video stream stops immediately. Attendance and all other functions keep working; the
   readiness endpoint reports `"streaming":"degraded"`. To keep live view switched off across
   restarts, also set `STREAMING_ENABLED=false` in `.env.production` and apply it
   (`$C up -d --wait --wait-timeout 180`): the API then refuses every stream request.

**Then:**

5. Establish who watched what and when from the `camera.stream_started` audit rows of the
   camera(s) and period concerned.
6. If the camera's own password may be exposed (for example it was shared outside the
   application), change it on the device and store the new one in the application.
7. If audio was a concern: the web client never requests audio, but the gateway cannot remove
   an audio track. Make sure audio is disabled on the camera's stream profile.
8. Check why access was possible: the user's role grants and site, the camera's site, and the
   camera's explicit assignments.
9. Notifications to affected people or authorities are the organization's legal decision. This
   repository contains no procedure for it. Escalate to the person named in section 7.

### 3.4 Database outage

Signs: `/health/ready` answers `503` with `"database":"error"`; the API log shows
`database health check failed`; most requests answer `500`; after an API restart the container
loops with `failed to start` (the API refuses to start without the database).
`/health/live` stays `200`, so the Docker health check does not show the problem.

**Impact: everything stops, including attendance.** Check-ins cannot be accepted while the
database is down; there is no offline queue. This is SEV 1 during working hours.

1. Tell the sites at once that employees must **note their times on paper**. The times are
   entered afterwards as corrections (playbook 3.6).
2. Find the cause.
   - Managed PostgreSQL: the provider's status page and console; connection limit reached;
     storage full; network or firewall change between the host and the database; an expired or
     changed password ([SECRETS-ROTATION.md](SECRETS-ROTATION.md), section 4.1).
   - Bundled PostgreSQL: `$C ps -a postgres`, `$C logs --no-color --tail 100 postgres`, and the
     free disk space of the host. A full disk is the most likely cause.
3. Do not restart the API in a loop. It reconnects on its own when the database answers again;
   if it does not, restart it once: `$C restart api`.
4. If the database cannot be brought back: restore ([BACKUP-RESTORE.md](BACKUP-RESTORE.md),
   section 5). Decide this with the incident lead, because everything since the last backup is
   lost. Keep the damaged database or volume for the investigation.
5. After recovery: run the checklist of [DEPLOYMENT.md](DEPLOYMENT.md), section 7, and have the
   paper times entered.

### 3.5 Media gateway outage

Signs: `/health/ready` reports `"streaming":"degraded"` (the status stays `200`); starting a
live view answers `503 STREAMING_UNAVAILABLE`; "test connection" reports `GATEWAY_UNAVAILABLE`.

**Impact: no live view. Attendance keeps working**, and so do sign-in, reports and camera
administration. Camera states are not turned to `OFFLINE` by a gateway outage; they keep their
last value until the gateway is back. This is SEV 3 unless live view is operationally critical
for you.

1. `$C ps -a mediamtx` and `$C logs --no-color --tail 100 mediamtx`.
2. Usual causes:
   - The container is not running. `$C up -d mediamtx`. It refuses to start when
     `MEDIAMTX_PUBLIC_HOSTS` is empty.
   - The API and the gateway disagree about `MEDIAMTX_AUTH_SHARED_SECRET` (one of them was
     started with an older `.env.production`). Apply the file to both:
     `$C up -d --wait --wait-timeout 180`.
   - The gateway is running and readiness is `ok`, but viewers see no picture: ports `8189/udp`
     and `8189/tcp` are blocked between the viewers and the host, or `MEDIAMTX_PUBLIC_HOSTS` is
     not the address viewers can reach. Signalling passes through nginx; the video does not.
3. After the gateway starts, it knows no camera (camera paths are kept in memory only). The
   API notices the restart and re-creates every path within about 30 seconds. No action needed.
4. If the gateway cannot be fixed quickly, leave it stopped. Nothing else depends on it.

### 3.6 Data-correction requests

Typical requests: "delete my wrong check-in", "I forgot to check out", "the times of last
Tuesday are wrong", "remove this audit entry".

**Rule: history is never edited or deleted.** The tables `attendance_events` and `audit_logs`
are append-only. A database trigger rejects every `UPDATE` and `DELETE` on them, and the
application's database role does not even have the privilege. A correction **appends** an
adjustment event that records the values before and after, the reason and the actor; the
attendance day is then recalculated. The original event stays visible.

How a correction is made:

| Who asks                             | Path                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The employee                         | Creates a correction request in the application (`POST /api/v1/attendance/corrections` with `localWorkDate`, `change`, `reason`). A reviewer with the permission `corrections:review` approves or rejects it (`POST /api/v1/attendance/corrections/:id/approve` or `/reject`). Nobody can review their own request. |
| A manager or administrator, directly | An adjustment (`POST /api/v1/attendance/adjustments` with `employeeId`, `change`, `reason`; permission `attendance:manage`). It appends an `ADMIN_ADJUSTMENT` event and an audit row `attendance.adjusted`.                                                                                                         |

The `change` is one of: `ADD_SESSION` (a forgotten working period), `EDIT_SESSION` (wrong start
or end), `VOID_SESSION` (a check-in that should not exist) and `EDIT_BREAK`. Times may not lie
in the future, a session may not overlap another one or exceed 24 hours, and a reason of 5 to
500 characters is mandatory.

What operations staff must **never** do, whoever asks:

- Run `UPDATE`, `DELETE` or `TRUNCATE` on `attendance_events` or `audit_logs`.
- Disable or drop the triggers `attendance_events_append_only` and `audit_logs_append_only`, or
  change the function `reject_append_only_modification`, as the owner role or as a superuser.
- Restore an older backup in order to "undo" a record.
- Edit attendance tables with SQL to save time. The derived totals would no longer match the
  events.

The right answer to "please delete it" is a `VOID_SESSION` adjustment with the reason. A wrong
audit row cannot be amended at all; write the clarification in the incident or ticket record.

**Not provided:** a tool for bulk corrections (for example after an outage: each correction is
one request), a procedure for erasing a person's data on request, and enforcement of the audit
retention setting (`auditRetentionDays` is stored but not applied; see
`docs/DATABASE-CONSTRAINTS.md`, section 3). Employees are never hard-deleted; they are set to
`TERMINATED`. A request for erasure or for retention-based deletion must go to the person
responsible for privacy (section 7) and needs a designed, reviewed, privileged procedure. Do
not improvise one.

### 3.7 Every administrator is locked out

Applies when no super administrator can sign in (lost authenticators, forgotten passwords, or
unreadable MFA secrets after a restore without the encryption key).

The bootstrap step creates an **additional** super administrator in the existing organization
when it is run with an e-mail address that has no account yet. Run the command of
[DEPLOYMENT.md](DEPLOYMENT.md), section 4.5, with a new address. The new account must change
its password and enrol MFA at first sign-in; it can then reset the passwords and MFA of the
other administrators (playbook 3.1, step 4).

This path needs access to the host and to `.env.production`, and it is **not written to the
audit log**. Record who ran it, when and why, and disable the extra account afterwards if it is
not a personal account. It has only ever been executed by CI against an empty database.

## 4. Other situations in brief

| Situation                     | First action                                                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API down, database fine       | `$C ps -a`, `$C logs --no-color --tail 100 api`. A message `Invalid environment configuration:` names the cause. Otherwise `$C up -d --wait --wait-timeout 180`. |
| Bad release                   | [ROLLBACK.md](ROLLBACK.md)                                                                                                                                       |
| Certificate expired           | Replace the files in `TLS_CERT_DIR`, `$C restart proxy` ([DEPLOYMENT.md](DEPLOYMENT.md), section 2.4)                                                            |
| Redis down                    | `$C up -d redis`. Meanwhile API rate limits are not enforced; nginx limits and the account lockout still are.                                                    |
| Flood of sign-in attempts     | Confirm in the proxy log (`status` 429 and 423). The limits hold by design; block the source addresses at the firewall. Do not raise `RATE_LIMIT_LOGIN_MAX`.     |
| Sensitive data found in a log | SEV 2. Preserve the line, restrict access to the log, rotate the exposed value (playbook 3.2), report the defect.                                                |

## 5. Evidence preservation

Do this before containment steps that restart or recreate containers, and before any restore.

1. **Container logs.** Docker keeps at most 50 MB per container and deletes a container's log
   when the container is recreated. Export immediately:

   ```bash
   STAMP=$(date -u +%Y%m%dT%H%M%SZ)
   for s in proxy api mediamtx redis web; do
     $C logs --no-color --timestamps "$s" > "incident-$STAMP-$s.log" 2>&1
   done
   $C ps -a > "incident-$STAMP-ps.txt"
   ```

2. **The audit log is the primary evidence, and it protects itself.** Every security-relevant
   action is a row in `audit_logs` with the action, the entity, the acting user, the time, the
   client address, sanitised metadata and the request id. The table is append-only: the
   application role can only insert and read, and a trigger rejects changes. Verify that the
   protection is intact with `deploy/sql/verify-least-privilege.sql` and the trigger query in
   [BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 5.3. If either fails, the audit log itself
   may have been tampered with: that is a SEV 1 finding.
3. **Take a database dump now** ([BACKUP-RESTORE.md](BACKUP-RESTORE.md), section 3) and store
   it with the incident record. It freezes the audit log, the `sessions` table (client address,
   browser, creation and last use of each session) and the `stream_sessions` table.
4. **Mind the automatic deletion.** The application removes dead login sessions 30 days after
   they ended, stream session rows 7 days after they expired, and camera health events after
   30 days. The audit log is never purged. If the incident reaches further back than these
   periods, only the audit log and your backups still hold the data.
5. **Correlate with the request id.** Every API response carries `X-Request-Id`, every error
   body carries `requestId`, the API log has it as `req.id`, the proxy log as `request_id`, and
   audit rows as `requestId`. Given one of them you can find the others. The audit viewer's
   search (`q`) also matches the request id.
6. **Do not** delete accounts, cameras or sessions that are part of the incident. Disable
   them. Do not "clean up" before the investigation is complete.
7. Keep the incident files outside the affected host, with restricted access. They contain
   personal data (addresses, user identifiers).

## 6. Post-incident review template

Write it within five working days. Blameless: describe systems and decisions, not culprits.

```text
Incident:            <short title>
Severity:            SEV <n>
Incident lead:       <role or name>
Detected:            <UTC time>, by <alert | user report | review>
Started:             <UTC time, known or estimated>
Contained:           <UTC time>
Resolved:            <UTC time>
Versions:            API_IMAGE <…>, WEB_IMAGE <…>

Summary
  <3–5 sentences: what happened, who was affected, how it ended>

Impact
  Users affected:              <who, how many, how long>
  Attendance affected:         <yes/no; period; how the gap was closed (corrections)>
  Live view affected:          <yes/no; cameras; period>
  Data exposed or altered:     <what, whose, evidence>
  Data lost:                   <period, if a restore was needed>

Timeline (UTC)
  <time>  <event or action>  <who>

Root cause
  <what made the incident possible; contributing factors>

Detection
  <how it was found; how long it went unnoticed; which signal should have caught it>

Response
  What went well:
  What went badly:
  Where the runbook was wrong or missing:

Evidence kept
  <log exports, dump, audit log queries, location, retention>

Secrets rotated
  <which, when>

Notifications
  <who was informed, when; legal or regulatory notifications decided by …>

Actions
  <action>  <owner>  <due date>
  (include: runbook corrections, new alerts, code or configuration fixes)
```

## 7. Roles and contacts (to be filled in by the owner)

**Not provided.** The repository names no people, no rota and no channel. Fill this in before
go-live and keep it current.

| Role                                               | Who | How to reach |
| -------------------------------------------------- | --- | ------------ |
| Incident lead (primary and deputy)                 |     |              |
| Operations on call                                 |     |              |
| Development contact for the API                    |     |              |
| Development contact for the web application        |     |              |
| Database provider support                          |     |              |
| Camera and network owner at each site              |     |              |
| Person responsible for privacy and notifications   |     |              |
| Business owner who decides on outage and data loss |     |              |
