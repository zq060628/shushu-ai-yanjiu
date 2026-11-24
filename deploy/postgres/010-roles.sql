-- New empty team cluster only. Never apply this initializer to an existing ledger.
-- Credentials are read by the bootstrap superuser from mounted files, not argv.
DO $roles$
DECLARE
    owner_password text := btrim(pg_read_file('/run/secrets/owner-password'), E'\r\n');
    runtime_password text := btrim(pg_read_file('/run/secrets/runtime-password'), E'\r\n');
BEGIN
    IF length(owner_password) < 32 OR length(runtime_password) < 32 THEN
        RAISE EXCEPTION 'team_password_too_short';
    END IF;
    EXECUTE format('CREATE ROLE ledger_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', owner_password);
    EXECUTE format('CREATE ROLE ledger_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', runtime_password);
END
$roles$;
ALTER DATABASE ledger OWNER TO ledger_owner;
REVOKE ALL ON DATABASE ledger FROM PUBLIC;
GRANT CONNECT ON DATABASE ledger TO ledger_runtime;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ledger_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ledger_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO ledger_runtime;
-- Do not expose new owner-defined functions to the runtime through PUBLIC.
ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner
    REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
