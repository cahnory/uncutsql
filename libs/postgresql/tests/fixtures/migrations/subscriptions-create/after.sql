CREATE TABLE t (id integer PRIMARY KEY);
CREATE PUBLICATION p FOR TABLE t;
CREATE SUBSCRIPTION s_keep CONNECTION 'host=publisher dbname=d' PUBLICATION remote_a WITH (connect = false, slot_name = NONE);
CREATE SUBSCRIPTION s_new CONNECTION 'host=publisher dbname=d user=repl' PUBLICATION remote_a, remote_b WITH (connect = false, slot_name = NONE, binary = true, streaming = on, synchronous_commit = remote_write, disable_on_error = true, password_required = false, run_as_owner = true, origin = none);
CREATE SUBSCRIPTION s_slot CONNECTION 'host=publisher dbname=d' PUBLICATION remote_a WITH (connect = false, slot_name = NONE);
