BEGIN;
ALTER SUBSCRIPTION s1 CONNECTION 'host=other dbname=d';
ALTER SUBSCRIPTION s1 SET PUBLICATION c WITH (refresh = false);
ALTER SUBSCRIPTION s1 SET (binary = false, disable_on_error = true, password_required = true);
ALTER SUBSCRIPTION s2 SET (streaming = parallel, synchronous_commit = 'off', run_as_owner = false, origin = 'any');
ALTER SUBSCRIPTION s3 SET PUBLICATION a, b WITH (refresh = false);
ALTER SUBSCRIPTION s4 OWNER TO CURRENT_USER;
COMMENT ON SUBSCRIPTION s3 IS 'after';
COMMIT;
