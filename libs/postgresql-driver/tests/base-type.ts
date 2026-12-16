// Test support: a base type, which no migration can create (its I/O functions are `internal`), so
// the engine is given the statements directly. It stays refused by `inspect` (ADR 0057 Decision 5.10).

/** The statements that create the base type `schema.name`, stored as an `integer`. */
export const baseTypeSql = (name: string, schema = "public"): string => `
  CREATE TYPE ${schema}.${name};
  CREATE FUNCTION ${schema}.${name}_in(cstring) RETURNS ${schema}.${name} LANGUAGE internal
    IMMUTABLE STRICT AS 'int4in';
  CREATE FUNCTION ${schema}.${name}_out(${schema}.${name}) RETURNS cstring LANGUAGE internal
    IMMUTABLE STRICT AS 'int4out';
  CREATE TYPE ${schema}.${name} (INPUT = ${schema}.${name}_in, OUTPUT = ${schema}.${name}_out,
    LIKE = pg_catalog.int4)`;
