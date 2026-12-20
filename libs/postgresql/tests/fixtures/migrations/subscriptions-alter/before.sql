CREATE SUBSCRIPTION s1 CONNECTION 'host=publisher dbname=d' PUBLICATION a, b WITH (connect = false, slot_name = NONE, binary = true, password_required = false);
CREATE SUBSCRIPTION s2 CONNECTION 'host=publisher dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE, streaming = on, synchronous_commit = local, origin = none, run_as_owner = true);
CREATE SUBSCRIPTION s3 CONNECTION 'host=publisher dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE);
COMMENT ON SUBSCRIPTION s3 IS 'before';
CREATE SUBSCRIPTION s4 CONNECTION 'host=publisher dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE);
ALTER SUBSCRIPTION s4 OWNER TO pg_read_all_data;
