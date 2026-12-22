-- ─────────────────────────────────────────────────────────────────────────────
-- cctv-api — least-privilege PostgreSQL roles (run ONCE per database, by the cluster admin)
--
--   cctv_migrator  owns every table/type/function (it runs `prisma migrate deploy`). Used only
--                  by the one-shot release step, never by a running API replica.
--   cctv_app       the running API. Plain DML only (see grants.sql): it owns nothing, cannot
--                  create objects, has no TRUNCATE anywhere and no UPDATE/DELETE on the
--                  append-only tables — so it can neither bypass nor drop the triggers on
--                  audit_logs / attendance_events.
--
-- Usage (connected to the TARGET database as its admin/owner; passwords come from the
-- environment so they never appear on a command line or in shell history):
--
--   export CCTV_MIGRATOR_DB_PASSWORD=…  CCTV_APP_DB_PASSWORD=…        # from the secrets manager
--   psql "postgresql://<admin>@<host>:5432/<database>" -v ON_ERROR_STOP=1 -f deploy/sql/roles.sql
--
-- Then:  prisma migrate deploy  (as cctv_migrator)  →  deploy/sql/grants.sql  (as cctv_migrator)
--        →  deploy/sql/verify-least-privilege.sql (as cctv_app).   See docs/ops/DEPLOYMENT.md.
--
-- Idempotent: re-running it only resets the two passwords and re-applies the grants.
-- Requires psql 15+ (\getenv). The ALTER ROLE … PASSWORD statements reach the server log when
-- log_statement is 'ddl' or 'all'; on such clusters set the passwords with \password instead.
-- ─────────────────────────────────────────────────────────────────────────────
\set ON_ERROR_STOP on

\getenv migrator_password CCTV_MIGRATOR_DB_PASSWORD
\getenv app_password CCTV_APP_DB_PASSWORD

-- Fail (non-zero exit) instead of silently creating password-less roles.
\if :{?migrator_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'CCTV_MIGRATOR_DB_PASSWORD is not set in the environment of psql'; END $$;
\endif
\if :{?app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'CCTV_APP_DB_PASSWORD is not set in the environment of psql'; END $$;
\endif

SELECT current_database() AS target_database \gset

-- 1. Roles (cluster-wide objects) ---------------------------------------------------------
SELECT 'CREATE ROLE cctv_migrator LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'cctv_migrator') \gexec
SELECT 'CREATE ROLE cctv_app LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'cctv_app') \gexec

ALTER ROLE cctv_migrator WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'migrator_password';
ALTER ROLE cctv_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_password';

-- Session defaults. A runaway report cannot hold a connection for ever, a forgotten
-- transaction cannot block a migration, and a migration waits for a lock only briefly
-- (it fails instead of queueing every API request behind it — just re-run the release step).
ALTER ROLE cctv_app SET statement_timeout = '30s';
ALTER ROLE cctv_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE cctv_app SET lock_timeout = '10s';
ALTER ROLE cctv_migrator SET lock_timeout = '15s';
ALTER ROLE cctv_migrator SET statement_timeout = 0;

-- 2. Database-level privileges ------------------------------------------------------------
REVOKE ALL ON DATABASE :"target_database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"target_database" TO cctv_migrator, cctv_app;
-- (no TEMPORARY, no CREATE: neither role creates schemas or temp tables)

-- 3. Schema "public" ----------------------------------------------------------------------
-- The migrator may create objects; the application may only use what exists.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO cctv_migrator;
GRANT USAGE ON SCHEMA public TO cctv_app;
REVOKE CREATE ON SCHEMA public FROM cctv_app;

-- Table privileges are granted by deploy/sql/grants.sql AFTER the migrations, by the role that
-- owns the tables (cctv_migrator). No ALTER DEFAULT PRIVILEGES on purpose: a new table is not
-- usable by the application until grants.sql names what the application may do with it.
