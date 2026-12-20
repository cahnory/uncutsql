-- WARNING: Subscription s_new is created with connect = false: the replication slot, ALTER SUBSCRIPTION s_new ENABLE and the first ALTER SUBSCRIPTION s_new REFRESH PUBLICATION happen outside the migration.
-- WARNING: Subscription s_slot is created with connect = false: the replication slot, ALTER SUBSCRIPTION s_slot ENABLE and the first ALTER SUBSCRIPTION s_slot REFRESH PUBLICATION happen outside the migration.
BEGIN;
CREATE SUBSCRIPTION s_new CONNECTION 'host=publisher dbname=d user=repl' PUBLICATION remote_a, remote_b WITH (connect = false, slot_name = NONE, binary = true, streaming = on, synchronous_commit = 'remote_write', disable_on_error = true, password_required = false, run_as_owner = true, origin = 'none');
CREATE SUBSCRIPTION s_slot CONNECTION 'host=publisher dbname=d' PUBLICATION remote_a WITH (connect = false, slot_name = NONE);
COMMIT;
