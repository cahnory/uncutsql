BEGIN;
CREATE PUBLICATION p_all FOR ALL TABLES WITH (publish = 'insert, update');
CREATE PUBLICATION p_empty;
CREATE PUBLICATION p_schema FOR TABLES IN SCHEMA app WITH (publish_via_partition_root = true);
CREATE PUBLICATION p_tables FOR TABLE public.t (id, name) WHERE (active);
COMMENT ON PUBLICATION p_empty IS 'nothing yet';
COMMIT;
