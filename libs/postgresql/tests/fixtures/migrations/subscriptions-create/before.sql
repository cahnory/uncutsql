CREATE TABLE t (id integer PRIMARY KEY);
CREATE PUBLICATION p FOR TABLE t;
CREATE SUBSCRIPTION s_keep CONNECTION 'host=publisher dbname=d' PUBLICATION remote_a WITH (connect = false, slot_name = NONE);
