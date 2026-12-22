# Monitoring

This document describes the health endpoints, the logs, what to alert on, and what you have to
build yourself.

> **Status: written from the configuration and the source code, not yet rehearsed.**
> No monitoring system has ever been connected to this stack, and nothing under `deploy/` has
> been executed on the development machine (there is no Docker on it). The thresholds in
> section 5 are starting values chosen without production data; adjust them after the first
> weeks of real traffic. **No metrics endpoint, dashboard, alert rule or log shipping is
> provided** (section 6).

The commands use the shorthand `C` defined in [DEPLOYMENT.md](DEPLOYMENT.md), section 3.3, and
are run from the `deploy/` directory.

## 1. Health endpoints

| Endpoint            | Served by         | Reachable from                                                             | Meaning                                                            |
| ------------------- | ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `GET /health/live`  | API               | Public: `https://<API_HOST>/health/live`                                   | The API process is running and answers HTTP. Checks no dependency. |
| `GET /health/ready` | API               | Only the network in `MONITORING_ALLOW`, or from inside the `api` container | The API can serve requests: the database answers.                  |
| `GET /nginx-health` | `proxy` container | Loopback inside the container only (Docker health check)                   | nginx is running.                                                  |
| `GET /healthz`      | `web` container   | Inside the container only (Docker health check)                            | The web server is running.                                         |

### 1.1 `/health/live`

Answers `200 {"status":"ok"}` whenever the process is alive. It stays `200` when the database is
down. Use it for an external uptime check and nothing else. The Docker health check of the
`api` container calls it every 15 seconds; requests to it are not written to any access log.

### 1.2 `/health/ready`

Each call checks three dependencies in parallel:

| Field              | Check                                                                     | Values                       | Effect on the HTTP status      |
| ------------------ | ------------------------------------------------------------------------- | ---------------------------- | ------------------------------ |
| `checks.database`  | `SELECT 1`, 2 second timeout                                              | `ok`, `error`                | `error` makes the answer `503` |
| `checks.redis`     | `PING`, 1.5 second timeout                                                | `ok`, `error`, `disabled`    | None. The answer stays `200`.  |
| `checks.streaming` | Authenticated call to the media gateway's Control API, 1.5 second timeout | `ok`, `degraded`, `disabled` | None. The answer stays `200`.  |

- Healthy: `200 {"status":"ok","checks":{"database":"ok","redis":"ok","streaming":"ok"}}`.
- Database down: `503 {"status":"unavailable","checks":{"database":"error", …}}`.
- **`streaming: "degraded"` never fails readiness.** The media gateway is unreachable or refuses
  the API's credentials. Live view is unavailable; attendance and everything else keep working.
  This is deliberate: a camera problem must never take attendance out of service.
- `streaming: "disabled"` means `STREAMING_ENABLED=false`. `redis: "disabled"` cannot occur in
  this stack (Redis is always configured).
- `redis: "error"` also leaves readiness at `200`. Rate limiting then fails open (requests are
  not limited by the API), while the per-account lockout and the nginx limits still apply.

Because the HTTP status only reflects the database, **a monitor must parse the body** and alert
on `redis` and `streaming` separately.

Every call reaches the database, Redis and the gateway. Do not probe more often than every
15 seconds.

### 1.3 Reaching `/health/ready`

The proxy forwards `/health/ready` only to the single network given in `MONITORING_ALLOW` and
answers `404` to everyone else, because the body lists dependency states.

**The default value `127.0.0.1/32` closes the route to everybody**, including the Docker host
itself: nginx runs in a container and never sees a request from the host as coming from
`127.0.0.1`. The CI smoke test relies on exactly this (it expects `404` from the host with the
default value). You have two options:

1. Probe from inside the API container. This needs no configuration and is what CI does:

   ```bash
   $C exec -T api node -e "fetch('http://127.0.0.1:4000/health/ready').then((r) => r.text()).then((t) => console.log(t))"
   ```

2. Set `MONITORING_ALLOW` to the network of your monitoring system and probe
   `https://<API_HOST>/health/ready`. Only one CIDR is supported. Which source address nginx
   sees for your monitoring system depends on the Docker network setup and has not been
   verified; send one request and read `remote_addr` in the proxy's access log
   (`$C logs --tail 20 proxy`) before you rely on it.

The `mediamtx` container has no Docker health check (its image has no shell). Its state is
visible only through `checks.streaming` and `$C ps mediamtx`.

## 2. Logs

Every container writes to standard output and standard error. Docker stores them with the
`json-file` driver, at most 5 files of 10 MB per container. **Older lines are deleted, and the
whole log of a container is deleted when the container is recreated** (every upgrade and
rollback). Log shipping is not provided; without it, the history is short and an upgrade erases
the evidence of the previous version.

Read them with `$C logs --no-color --timestamps --tail 200 <service>`.

### 2.1 API (`api`)

One JSON object per line.

| Field                                                      | Content                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `level`                                                    | `trace`, `debug`, `info`, `warn`, `error`, `fatal` (minimum level: `LOG_LEVEL`)                                                                                                                                             |
| `time`                                                     | ISO 8601 timestamp, UTC                                                                                                                                                                                                     |
| `service`, `env`                                           | `cctv-api`, `production`                                                                                                                                                                                                    |
| `msg`                                                      | The message, for example `cctv-api listening`, `request completed`, `database health check failed`                                                                                                                          |
| `req.id`                                                   | The request id (`req_…`). The same value is returned to the client in the `X-Request-Id` header and in every error body as `requestId`, is stored in audit log rows, and appears as `request_id` in the proxy's access log. |
| `req.method`, `req.path`, `res.statusCode`, `responseTime` | The request line without the query string, the status, and the duration in milliseconds                                                                                                                                     |
| `userId`, `organizationId`                                 | Present on requests of a signed-in user (identifiers, not names)                                                                                                                                                            |
| `module`                                                   | Present on lines written by a background job                                                                                                                                                                                |
| `err`                                                      | Error type, message and stack for unexpected errors                                                                                                                                                                         |

One access line is written per request: level `info` for a status below 400, `warn` for 4xx,
`error` for 5xx. Requests to `/health/…` are not logged.

Useful messages: `cctv-api listening` (start), `shutting down` (stop signal received),
`Invalid environment configuration:` (refused to start; lists every problem), `failed to start`,
`database health check failed`, `redis error`,
`redis unavailable for security state; using process memory`, `maintenance pass failed`,
`login failed`.

### 2.2 Reverse proxy (`proxy`)

One JSON object per request (`deploy/nginx/nginx.conf`): `time`, `remote_addr`, `host`,
`method`, `path`, `status`, `bytes_sent`, `request_time`, `upstream_time`, `upstream_status`,
`request_id`, `limit_req`, `tls`, `user_agent`. The field `limit_req` shows whether the request
was passed, delayed or rejected by an nginx rate limit. The field `host` tells you which of the
three public hosts was called. Errors of nginx itself go to standard error at level `warn`.

### 2.3 Media gateway (`mediamtx`)

JSON lines; the level comes from `MEDIAMTX_LOG_LEVEL` (default `info`). The lines contain camera
addresses (`host:port`) in source error messages, so treat this log as internal. **Never run the
gateway at `debug` in production.**

### 2.4 What is never logged

By construction (for the camera and streaming items this is also proven against a real gateway,
with the API at `debug` level, by the suite described in `docs/STREAMING.md`, section 17.4):

- Request and response bodies, cookies, and query strings (API and proxy log the path only).
- The `Authorization` header, the CSRF token, session cookies, access and refresh tokens.
- Passwords, password hashes, MFA secrets and MFA codes. The API logger also redacts any field
  named `password`, `token`, `secret`, `authorization`, `cookie`, `credential` and their
  variants, up to three levels deep.
- RTSP addresses, camera user names and passwords, camera stream paths.
- Stream tokens (they travel only in the `Authorization` header of the WHEP request).
- The e-mail address of a failed sign-in (the line says `login failed` with a reason only).
- Audit log metadata is sanitised the same way before it is stored.

What the logs **do** contain and makes them personal data: client IP addresses, user agents and
user identifiers. Apply your retention policy to shipped logs.

If you ever find one of the items above in a log, treat it as a security incident
([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md)) and report it as a defect.

## 3. Where the signals come from

There is no metrics endpoint, so every signal is derived from one of five sources.

| Source                                 | How to read it                                                                                                                                                                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health endpoints                       | Section 1                                                                                                                                                                                                                                               |
| Proxy access log                       | `status`, `request_time`, `limit_req`, `path`, `host` per request                                                                                                                                                                                       |
| API log                                | `level`, `msg`, `res.statusCode`, `responseTime`                                                                                                                                                                                                        |
| Database (audit log and camera tables) | SQL as a read-only user, or the API endpoints `GET /api/v1/audit-logs`, `GET /api/v1/dashboard/summary`, `GET /api/v1/reports/camera-health` with an account that has the permissions `audit:read`, `dashboard:view`, `reports:view` and `cameras:read` |
| Host and Docker                        | `$C ps -a`, `docker stats`, disk usage, the provider's database metrics                                                                                                                                                                                 |

A read-only database role for monitoring is **not provided**: `deploy/sql/roles.sql` creates
only `cctv_app` and `cctv_migrator`. Create one yourself if you want to alert from SQL; never
give a monitoring system the migrator credentials.

Useful queries:

```sql
-- Sign-in trouble in the last 15 minutes
SELECT action, count(*) FROM audit_logs
 WHERE created_at > now() - interval '15 minutes'
   AND action IN ('auth.login_failed', 'auth.account_locked', 'auth.refresh_reuse_detected')
 GROUP BY 1;

-- Camera states right now
SELECT status, count(*) FROM cameras WHERE deleted_at IS NULL GROUP BY 1;

-- Is the camera health job running? (must be recent while streaming is enabled)
SELECT max(last_health_check_at) FROM cameras WHERE deleted_at IS NULL;

-- Database connections of the application
SELECT usename, state, count(*) FROM pg_stat_activity
 WHERE datname = current_database() GROUP BY 1, 2;
```

## 4. What to alert on

| #   | Signal                         | Why it matters                                                                                                                                                                                                                                                 | Source                                                                                                |
| --- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | 5xx rate                       | Users cannot work. `502`/`503`/`504` with the code `SERVICE_UNAVAILABLE` come from the proxy when the API is down; `500 INTERNAL_ERROR` comes from the API.                                                                                                    | Proxy log `status`; API log `level` = `error`                                                         |
| 2   | Liveness                       | The API process or the proxy is down.                                                                                                                                                                                                                          | External check of `https://<API_HOST>/health/live` and `https://<APP_HOST>/`                          |
| 3   | Readiness                      | `503`: the database is unreachable; nothing works, including attendance.                                                                                                                                                                                       | `/health/ready`                                                                                       |
| 4   | Redis state                    | `redis: "error"`: API rate limits fail open and the single-use markers for MFA codes fall back to process memory.                                                                                                                                              | `/health/ready` body; API log `redis error`                                                           |
| 5   | Gateway down                   | `streaming: "degraded"`: no live view. Stream requests answer `503 STREAMING_UNAVAILABLE`.                                                                                                                                                                     | `/health/ready` body; `$C ps mediamtx`                                                                |
| 6   | Database connections           | The API holds a pool of `connection_limit` connections (10 in the example `DATABASE_URL`). A saturated pool or server shows up as slow requests and `500`s. The role `cctv_app` has a 30 second statement timeout, so a runaway query is cancelled and logged. | `pg_stat_activity`; provider metrics; API log errors                                                  |
| 7   | Login lockouts and rate limits | Password guessing or a broken client. An account locks for 15 minutes after 5 consecutive failures (`423 ACCOUNT_LOCKED`); login is also limited per address by the API (`RATE_LIMIT_LOGIN_MAX` per `RATE_LIMIT_LOGIN_WINDOW_SECONDS`) and by nginx (`429`).   | Audit actions `auth.account_locked`, `auth.login_failed`; proxy log `status` 423 and 429, `limit_req` |
| 8   | Refresh-token reuse            | A refresh token was presented again after it had been replaced: possible session theft. The API revokes the session.                                                                                                                                           | Audit action `auth.refresh_reuse_detected`                                                            |
| 9   | Camera health                  | Cameras that are `OFFLINE` or `ERROR`. The health job checks every `CAMERA_HEALTH_INTERVAL_SECONDS` (60) and is skipped while the gateway is unreachable, so during a gateway outage camera states go stale instead of turning `OFFLINE`.                      | `cameras.status`; `GET /api/v1/dashboard/summary`; `GET /api/v1/reports/camera-health`                |
| 10  | Attendance failures            | The function that must not be degraded.                                                                                                                                                                                                                        | Proxy log: `status` ≥ 500 where `path` starts with `/api/v1/attendance/`                              |
| 11  | Disk                           | A full disk stops PostgreSQL (bundled database) and Docker logging. Container logs take up to 50 MB per container.                                                                                                                                             | Host: Docker data directory and the `postgres-data` volume                                            |
| 12  | Certificate expiry             | One certificate serves all three hosts. When it expires, everything stops for browsers. Renewal is not automated here.                                                                                                                                         | See the command below                                                                                 |
| 13  | Container restarts and memory  | Every container has a memory limit; a container that exceeds it is killed and restarted.                                                                                                                                                                       | `$C ps -a`, `docker stats`, Docker events                                                             |
| 14  | Backup age                     | Backups are not automated; a silent failure is found only when a restore is needed.                                                                                                                                                                            | Age and size of the newest dump ([BACKUP-RESTORE.md](BACKUP-RESTORE.md))                              |
| 15  | Host clock                     | The server clock is authoritative for attendance times, and TOTP codes depend on it.                                                                                                                                                                           | Host time synchronisation status                                                                      |
| 16  | Latency                        | Slow answers at shift change.                                                                                                                                                                                                                                  | Proxy log `request_time`                                                                              |

Certificate expiry check (replace the host name; run it for one of the three names):

```bash
openssl s_client -connect app.example.com:443 -servername app.example.com < /dev/null 2> /dev/null \
  | openssl x509 -noout -enddate
```

Sign-in attempts for e-mail addresses that have no account are counted and locked like real
accounts, but they have no audit row (there is no user to attach it to). They are visible only
as `login failed` lines in the API log and as `423` responses in the proxy log.

## 5. Suggested thresholds

Starting values. "Page" means wake somebody; "ticket" means handle during working hours.

| Signal                                                                       | Ticket                                       | Page                                                           |
| ---------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------- |
| 5xx share of API requests                                                    | Above 1 % for 10 minutes                     | Above 5 % for 5 minutes, or only 502/503/504 for 2 minutes     |
| `/health/live` from outside                                                  | —                                            | 3 consecutive failures at a 30 second interval                 |
| `/health/ready` status `503`                                                 | —                                            | 2 consecutive failures at a 30 second interval                 |
| `checks.redis` = `error`                                                     | For 5 minutes                                | For 30 minutes                                                 |
| `checks.streaming` = `degraded`                                              | For 2 minutes                                | For 10 minutes, if live view is operationally critical for you |
| Database connections in use                                                  | Above 70 % of the server's `max_connections` | Above 90 %                                                     |
| `auth.account_locked` events                                                 | More than 5 in 15 minutes                    | More than 20 in 15 minutes                                     |
| `auth.refresh_reuse_detected` events                                         | Every occurrence                             | —                                                              |
| `429` on `/api/v1/auth/…` (proxy log)                                        | More than 50 in 5 minutes                    | —                                                              |
| A camera `OFFLINE` or `ERROR`                                                | For 10 minutes                               | More than 20 % of all cameras at the same time for 5 minutes   |
| Newest `last_health_check_at` older than 5 minutes while `streaming` is `ok` | Yes                                          | —                                                              |
| 5xx on `/api/v1/attendance/…`                                                | Any                                          | More than 5 in 5 minutes                                       |
| Disk used                                                                    | 75 %                                         | 90 %                                                           |
| Certificate days remaining                                                   | 21                                           | 7                                                              |
| A container restarted                                                        | Once                                         | 3 times in 15 minutes                                          |
| Newest backup                                                                | Older than 26 hours                          | Older than 50 hours                                            |
| Median API `request_time`, excluding `/socket.io/` and reports               | Above 1 second for 10 minutes                | Above 5 seconds for 5 minutes                                  |

Expected noise that should not alert: a short burst of `503 SERVICE_UNAVAILABLE` and of
realtime reconnects during every upgrade; `401 UNAUTHENTICATED` followed by a successful
`POST /api/v1/auth/refresh` (the access token lives 15 minutes and is renewed this way);
`streaming: "degraded"` for up to about 30 seconds after the gateway restarts.

## 6. What is not provided out of the box

- **No metrics endpoint.** The API exposes no `/metrics`; the media gateway's metrics listener
  is switched off (`metrics: false` in `docker/mediamtx/mediamtx.yml`). Request rates, latency
  percentiles and the number of realtime connections must be derived from logs.
- **No log shipping or aggregation.** Logs stay in Docker's rotating files on the host.
- **No dashboards and no alert rules** for any monitoring product.
- **No external uptime check.**
- **No alert routing or on-call schedule.**
- **No read-only database role** for monitoring queries.
- **No backup monitoring** (and no automated backup).
- **No certificate renewal** and no expiry alert.
- **No tracing**, and no slow-query logging configuration for PostgreSQL.
- **No stream-start success metric.** The audit log records `camera.stream_started` when a
  session is issued; whether video actually reached the browser is not recorded anywhere.

Until these exist, the minimum workable setup is: an external check of `/health/live`, a
scheduled job on the host that runs the readiness probe of section 1.3 and parses the body, a
log shipper for the `proxy` and `api` containers, a disk alert, and a calendar reminder for the
certificate.
