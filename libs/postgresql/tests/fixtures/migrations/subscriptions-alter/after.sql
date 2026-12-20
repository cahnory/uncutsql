CREATE SUBSCRIPTION s1 CONNECTION 'host=other dbname=d' PUBLICATION c WITH (connect = false, slot_name = NONE, disable_on_error = true);
CREATE SUBSCRIPTION s2 CONNECTION 'host=publisher dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE);
CREATE SUBSCRIPTION s3 CONNECTION 'host=publisher dbname=d' PUBLICATION a, b WITH (connect = false, slot_name = NONE);
COMMENT ON SUBSCRIPTION s3 IS 'after';
CREATE SUBSCRIPTION s4 CONNECTION 'host=publisher dbname=d' PUBLICATION a WITH (connect = false, slot_name = NONE);
