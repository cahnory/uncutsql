CREATE FUNCTION pl_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
CREATE FUNCTION pl_inline(internal) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_inline_handler';
CREATE FUNCTION pl_validator(oid) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_validator';
CREATE LANGUAGE pl_a HANDLER pl_handler VALIDATOR pl_validator;
CREATE LANGUAGE pl_b HANDLER pl_handler;
CREATE TRUSTED LANGUAGE pl_c HANDLER pl_handler;
CREATE TRUSTED LANGUAGE pl_d HANDLER pl_handler;
ALTER LANGUAGE pl_d OWNER TO pg_read_all_data;
CREATE FUNCTION in_a() RETURNS integer LANGUAGE pl_a AS $$ BEGIN RETURN 1; END $$;
