CREATE TABLE t (a integer);
CREATE FUNCTION pl_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler';
CREATE FUNCTION pl_inline(internal) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_inline_handler';
CREATE FUNCTION pl_validator(oid) RETURNS void LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_validator';
CREATE TRUSTED LANGUAGE pl_full HANDLER pl_handler INLINE pl_inline VALIDATOR pl_validator;
CREATE LANGUAGE pl_plain HANDLER pl_handler;
CREATE FUNCTION in_full() RETURNS integer LANGUAGE pl_full AS $$ BEGIN RETURN 1; END $$;
