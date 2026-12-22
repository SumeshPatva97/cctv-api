-- ─────────────────────────────────────────────────────────────────────────────
-- cctv-api — table privileges of the runtime role `cctv_app`.
--
-- Run as `cctv_migrator` (the owner of the tables) after EVERY `prisma migrate deploy`; the
-- `migrate` service of deploy/docker-compose.prod.yml does both in one step:
--
--   prisma migrate deploy
--   prisma db execute --file deploy/sql/grants.sql --schema prisma/schema.prisma
--   (or: psql --single-transaction -v ON_ERROR_STOP=1 -f deploy/sql/grants.sql)
--
-- Plain SQL on purpose (no psql meta-commands) so that `prisma db execute` can run it from the
-- API image, which has no psql. `prisma db execute` sends the file as one batch = one implicit
-- transaction, so the running application never observes a half-applied state.
--
-- Rules
--   * SELECT, INSERT, UPDATE on every application table.
--   * DELETE only on the tables the application really deletes from (list below — it is
--     checked against the source by tests/security/db-grants.test.ts).
--   * audit_logs and attendance_events: SELECT + INSERT only. The append-only triggers already
--     reject UPDATE/DELETE; without the privilege the statement does not even reach them, and
--     TRUNCATE (which row-level triggers do not see) is impossible.
--   * No TRUNCATE, REFERENCES or TRIGGER privilege anywhere; no access to _prisma_migrations.
--   * Idempotent: everything is revoked first, then granted again.
-- ─────────────────────────────────────────────────────────────────────────────

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM cctv_app;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM cctv_app;
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO cctv_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cctv_app;

-- Tables with real row deletion in the application (everything else is archived/disabled):
GRANT DELETE ON TABLE
  "idempotency_keys",            -- claim release + 24 h purge job
  "sessions",                    -- purge of long-dead sessions (maintenance job)
  "stream_sessions",             -- purge of expired playback authorizations
  "user_roles",                  -- role assignment removed
  "role_permissions",            -- role edited / catalog sync
  "roles",                       -- custom role deleted
  "permissions",                 -- catalog sync removes retired permission keys
  "employee_shift_assignments",  -- assignment removed
  "camera_secrets",              -- credentials cleared / camera deleted
  "camera_assignments",          -- assignment removed
  "camera_health_events"         -- retention purge
TO cctv_app;

-- Append-only audit trail: read and append, nothing else.
REVOKE ALL PRIVILEGES ON TABLE "audit_logs", "attendance_events" FROM cctv_app;
GRANT SELECT, INSERT ON TABLE "audit_logs", "attendance_events" TO cctv_app;

-- Migration bookkeeping belongs to the migrator alone.
REVOKE ALL PRIVILEGES ON TABLE "_prisma_migrations" FROM cctv_app;
