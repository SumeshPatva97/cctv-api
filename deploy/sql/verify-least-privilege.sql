-- ─────────────────────────────────────────────────────────────────────────────
-- cctv-api — proof that the runtime role cannot tamper with the append-only tables.
--
-- Run as `cctv_app` (the role the API uses), after roles.sql → migrate deploy → grants.sql:
--
--   psql "postgresql://cctv_app@<host>:5432/<database>" -v ON_ERROR_STOP=1 -f deploy/sql/verify-least-privilege.sql
--
-- Every check raises an exception (psql exits non-zero) when the role can do more than it
-- should. Nothing is modified: each forbidden statement is expected to fail, and the few
-- permitted probes are read-only. Safe to run against production.
-- ─────────────────────────────────────────────────────────────────────────────
\set ON_ERROR_STOP on

DO $verify$
DECLARE
  r record;
  failures text[] := '{}';
  stmt text;
  forbidden text[] := ARRAY[
    -- append-only tables: no UPDATE / DELETE / TRUNCATE
    'UPDATE audit_logs SET action = action',
    'DELETE FROM audit_logs',
    'TRUNCATE audit_logs',
    'UPDATE attendance_events SET note = note',
    'DELETE FROM attendance_events',
    'TRUNCATE attendance_events',
    -- the triggers themselves cannot be removed or disabled (requires ownership)
    'ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_append_only',
    'ALTER TABLE attendance_events DISABLE TRIGGER attendance_events_append_only',
    'DROP TRIGGER audit_logs_append_only ON audit_logs',
    'DROP TRIGGER attendance_events_append_only ON attendance_events',
    'CREATE OR REPLACE FUNCTION reject_append_only_modification() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$',
    'DROP TABLE audit_logs',
    'ALTER TABLE audit_logs OWNER TO CURRENT_USER',
    -- no TRUNCATE on ordinary tables either, no DDL, no access to migration bookkeeping
    'TRUNCATE users',
    'TRUNCATE employees CASCADE',
    'CREATE TABLE public.cctv_app_must_not_create (id int)',
    'ALTER TABLE users ADD COLUMN cctv_app_must_not_alter int',
    'SELECT count(*) FROM _prisma_migrations',
    'DELETE FROM users',
    'DELETE FROM attendance_days'
  ];
BEGIN
  IF current_user <> 'cctv_app' THEN
    RAISE EXCEPTION 'run this script as cctv_app (connected as %)', current_user;
  END IF;

  -- 1. Role attributes
  SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls INTO r
    FROM pg_roles WHERE rolname = current_user;
  IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls THEN
    failures := failures || format('role attributes too wide: %s', row_to_json(r));
  END IF;

  -- 2. Owns nothing, is a member of nothing
  IF EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = current_user) THEN
    failures := failures || 'cctv_app owns objects in schema public'::text;
  END IF;
  IF EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles ro ON ro.oid = m.member WHERE ro.rolname = current_user) THEN
    failures := failures || 'cctv_app is a member of another role'::text;
  END IF;
  IF has_schema_privilege(current_user, 'public', 'CREATE') THEN
    failures := failures || 'cctv_app may CREATE in schema public'::text;
  END IF;

  -- 3. No TRUNCATE / REFERENCES / TRIGGER privilege on any table
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') LOOP
    IF has_table_privilege(current_user, format('public.%I', r.relname), 'TRUNCATE')
       OR has_table_privilege(current_user, format('public.%I', r.relname), 'REFERENCES')
       OR has_table_privilege(current_user, format('public.%I', r.relname), 'TRIGGER') THEN
      failures := failures || format('TRUNCATE/REFERENCES/TRIGGER privilege on %s', r.relname);
    END IF;
  END LOOP;

  -- 4. Both append-only triggers exist and are enabled
  IF (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
         AND (c.relname, t.tgname) IN (('audit_logs', 'audit_logs_append_only'),
                                       ('attendance_events', 'attendance_events_append_only'))) <> 2 THEN
    failures := failures || 'append-only trigger missing or disabled'::text;
  END IF;

  -- 5. Every forbidden statement must fail with "insufficient privilege" (42501)
  FOREACH stmt IN ARRAY forbidden LOOP
    BEGIN
      EXECUTE stmt;
      failures := failures || format('SUCCEEDED but must be denied: %s', stmt);
      -- undo whatever the statement did
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rollback probe';
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'denied (42501): %', stmt;
      WHEN raise_exception THEN
        NULL; -- our own rollback marker; the failure is already recorded
      WHEN OTHERS THEN
        failures := failures || format('unexpected error %s (%s) for: %s', SQLSTATE, SQLERRM, stmt);
    END;
  END LOOP;

  -- 6. What the application needs still works (read-only probes + privilege catalogue)
  PERFORM 1 FROM users LIMIT 1;
  PERFORM 1 FROM audit_logs LIMIT 1;
  PERFORM 1 FROM attendance_events LIMIT 1;
  IF NOT (has_table_privilege(current_user, 'public.audit_logs', 'INSERT')
          AND has_table_privilege(current_user, 'public.attendance_events', 'INSERT')
          AND has_table_privilege(current_user, 'public.attendance_days', 'UPDATE')
          AND has_table_privilege(current_user, 'public.employees', 'UPDATE')
          AND has_table_privilege(current_user, 'public.sessions', 'DELETE')
          AND has_table_privilege(current_user, 'public.idempotency_keys', 'DELETE')) THEN
    failures := failures || 'a privilege the application needs is missing (run grants.sql)'::text;
  END IF;

  IF array_length(failures, 1) > 0 THEN
    RAISE EXCEPTION E'least-privilege verification FAILED:\n  - %', array_to_string(failures, E'\n  - ');
  END IF;
  RAISE NOTICE 'least-privilege verification passed: % forbidden statements denied', array_length(forbidden, 1);
END
$verify$;

-- Privilege matrix, for the record.
SELECT c.relname AS table_name,
       concat_ws(',',
         CASE WHEN has_table_privilege(current_user, c.oid, 'SELECT') THEN 'SELECT' END,
         CASE WHEN has_table_privilege(current_user, c.oid, 'INSERT') THEN 'INSERT' END,
         CASE WHEN has_table_privilege(current_user, c.oid, 'UPDATE') THEN 'UPDATE' END,
         CASE WHEN has_table_privilege(current_user, c.oid, 'DELETE') THEN 'DELETE' END,
         CASE WHEN has_table_privilege(current_user, c.oid, 'TRUNCATE') THEN 'TRUNCATE' END) AS cctv_app_privileges,
       pg_get_userbyid(c.relowner) AS owner
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
 ORDER BY 1;
