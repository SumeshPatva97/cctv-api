# Database constraints outside the Prisma schema

`prisma/schema.prisma` is the database contract, but Prisma cannot express partial unique
indexes, CHECK constraints or triggers. Those rules are hand-written SQL appended to the
initial migration (`prisma/migrations/20261130135247_init/migration.sql`, section
"Hand-written SQL"). They are the last line of defence: even a bug in application code, a
race between two requests or an operator with plain DML access cannot violate them.

Every rule below is proven by `tests/integration/database-constraints.test.ts`
(the test inserts the bad data and asserts that PostgreSQL rejects it).

**When you change one of these, change all three: the migration, this file, the test.**

## 1. Partial unique indexes

| Index                                     | Definition                                                          | Why                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_roles_user_id_role_id_org_wide_key` | `UNIQUE (user_id, role_id) WHERE site_id IS NULL`                   | A user holds a role organization-wide at most once. The Prisma index on `(user_id, role_id, site_id)` cannot do this because PostgreSQL treats `NULL`s as distinct. |
| `work_sessions_one_open_per_employee_key` | `UNIQUE (employee_id) WHERE ended_at IS NULL AND voided_at IS NULL` | At most one open work session per employee — two simultaneous check-ins cannot both succeed. Ending **or voiding** a session frees the slot.                        |
| `breaks_one_open_per_work_session_key`    | `UNIQUE (work_session_id) WHERE ended_at IS NULL`                   | At most one open break per work session.                                                                                                                            |

A violation surfaces in Prisma as `P2002`; the API error middleware maps an unhandled `P2002`
to `409 CONFLICT`. Services that expect the race (attendance check-in) should catch it and
answer `409 INVALID_STATE_TRANSITION` instead.

## 2. CHECK constraints

| Table             | Constraint                                                  | Rule                                                              |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------------------- |
| `work_sessions`   | `work_sessions_ended_at_not_before_started_at_check`        | `ended_at IS NULL OR ended_at >= started_at`                      |
| `breaks`          | `breaks_ended_at_not_before_started_at_check`               | `ended_at IS NULL OR ended_at >= started_at`                      |
| `stream_sessions` | `stream_sessions_expires_at_after_created_at_check`         | `expires_at > created_at`                                         |
| `shifts`          | `shifts_start_local_time_format_check`                      | `start_local_time ~ '^([01][0-9]\|2[0-3]):[0-5][0-9]$'` (`HH:mm`) |
| `shifts`          | `shifts_end_local_time_format_check`                        | `end_local_time ~ '^([01][0-9]\|2[0-3]):[0-5][0-9]$'` (`HH:mm`)   |
| `shifts`          | `shifts_late_grace_minutes_non_negative_check`              | `late_grace_minutes >= 0`                                         |
| `attendance_days` | `attendance_days_gross_work_seconds_non_negative_check`     | `gross_work_seconds >= 0`                                         |
| `attendance_days` | `attendance_days_break_seconds_non_negative_check`          | `break_seconds >= 0`                                              |
| `attendance_days` | `attendance_days_deducted_break_seconds_non_negative_check` | `deducted_break_seconds >= 0`                                     |
| `attendance_days` | `attendance_days_net_work_seconds_non_negative_check`       | `net_work_seconds >= 0`                                           |
| `attendance_days` | `attendance_days_late_minutes_non_negative_check`           | `late_minutes >= 0`                                               |

Notes

- An overnight shift (`end_local_time <= start_local_time`, e.g. `22:00`–`06:00`) is valid; the
  constraints only check the format of each time.
- Equal timestamps are allowed (`ended_at = started_at`, a zero-length session/break).
- The two `*_minutes` checks go slightly beyond the "second counters" the plan asked for; they
  protect the same kind of derived, never-negative value.
- A CHECK violation is not a Prisma "known request error"; it reaches the API error middleware as
  an unknown error and is answered with an opaque `500 INTERNAL_ERROR` (it always indicates an
  application bug — validate in the service first).

## 3. Append-only tables

`audit_logs` and `attendance_events` are the audit source of truth. Both have a row-level
trigger that rejects every `UPDATE` and `DELETE`:

```sql
CREATE FUNCTION reject_append_only_modification() RETURNS trigger ... RAISE EXCEPTION
  'table "%" is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';

CREATE TRIGGER audit_logs_append_only        BEFORE UPDATE OR DELETE ON audit_logs        FOR EACH ROW ...;
CREATE TRIGGER attendance_events_append_only BEFORE UPDATE OR DELETE ON attendance_events FOR EACH ROW ...;
```

Consequences worth knowing

- Corrections never edit history: an attendance correction **appends** an `ADMIN_ADJUSTMENT`
  event; an audit entry is never amended.
- The foreign keys of both tables are `ON DELETE RESTRICT`, so a user, employee or organization
  that is referenced by an audit row or an attendance event cannot be hard-deleted. Disable /
  archive instead (the API never hard-deletes these).
- `TRUNCATE` is not covered by row-level triggers. The test harness relies on that to empty the
  test database; in production the application role must not be granted `TRUNCATE` (nor
  ownership of these tables, which would allow dropping the trigger).
- **Audit retention** (`organization.settings.auditRetentionDays`) is _not_ implemented: purging
  old audit rows needs a deliberate, privileged procedure (e.g. a migration-owned function run
  by a separate role, or detaching monthly partitions). It must not be done by weakening the
  trigger for the application role.

## 4. Verifying

```powershell
npm test                 # includes tests/integration/database-constraints.test.ts
npm run db:migrate       # prisma migrate deploy — works from an empty database
npm run db:drift         # prisma migrate diff: migrations vs schema.prisma → "No difference detected"
```

`prisma migrate diff` does not see partial indexes, CHECK constraints or triggers, so it reports
no drift for them; conversely, **never run `prisma db push` against a real database** — it knows
nothing about this SQL. New databases must always be built with `prisma migrate deploy`.
