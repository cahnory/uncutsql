// One object of each modelled member kind (ADR 0061 Decision 13.3), shared by the unit tests and
// the native `pg_depend` tests of `ALTER EXTENSION … ADD | DROP`.
import type { DatabaseSchema } from "@uncutsql/core";

/** The objects, with two extensions to be members of and a second schema. */
export const memberBase = `CREATE SCHEMA s; CREATE SCHEMA o;
CREATE EXTENSION citext; CREATE EXTENSION hstore;
CREATE TABLE t (a int); CREATE TABLE o.x (a int);
CREATE VIEW v AS SELECT a FROM t;
CREATE MATERIALIZED VIEW mv AS SELECT a FROM t;
CREATE SEQUENCE q;
CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql AS 'select 1';
CREATE PROCEDURE pr(int) LANGUAGE sql AS 'select 1';
CREATE AGGREGATE ag(int) (sfunc = int4pl, stype = int);
CREATE TYPE ty AS ENUM ('a');
CREATE TYPE comp AS (a int);
CREATE DOMAIN dm AS int;
CREATE COLLATION co (provider = libc, locale = 'C');
CREATE FUNCTION g() RETURNS event_trigger LANGUAGE plpgsql AS 'begin end';
CREATE EVENT TRIGGER et ON ddl_command_end EXECUTE FUNCTION g();
`;

export interface MemberCase {
  /** `pg_describe_object` of the member, with the row type and array type of a relation or type. */
  readonly descriptions: readonly string[];
  /** The bag of the model that holds `postgresql:memberOf`. */
  readonly holder: (database: DatabaseSchema) => Readonly<Record<string, unknown>> | undefined;
  /** What follows `ALTER EXTENSION e ADD`. */
  readonly member: string;
}

export const memberCases: readonly MemberCase[] = [
  {
    descriptions: ["schema o"],
    holder: (db) => db.namespaces?.find((item) => item.name === "o")?.options,
    member: "SCHEMA o",
  },
  {
    descriptions: ["table t", "type t", "type t[]"],
    holder: (db) => db.tables.find((item) => item.name === "t")?.options,
    member: "TABLE t",
  },
  {
    descriptions: ["type v", "type v[]", "view v"],
    holder: (db) => db.views?.find((item) => item.name === "v")?.options,
    member: "VIEW v",
  },
  {
    descriptions: ["materialized view mv", "type mv", "type mv[]"],
    holder: (db) => db.views?.find((item) => item.name === "mv")?.options,
    member: "MATERIALIZED VIEW mv",
  },
  {
    descriptions: ["sequence q"],
    holder: (db) => db.sequences?.find((item) => item.name === "q")?.definition,
    member: "SEQUENCE q",
  },
  {
    descriptions: ["function f(integer)"],
    holder: (db) => db.functions?.find((item) => item.name === "f")?.definition,
    member: "FUNCTION f(int)",
  },
  {
    descriptions: ["function f(integer)"],
    holder: (db) => db.functions?.find((item) => item.name === "f")?.definition,
    member: "ROUTINE f(int)",
  },
  {
    descriptions: ["function pr(integer)"],
    holder: (db) => db.functions?.find((item) => item.name === "pr")?.definition,
    member: "PROCEDURE pr(int)",
  },
  {
    descriptions: ["function ag(integer)"],
    holder: (db) => db.functions?.find((item) => item.name === "ag")?.definition,
    member: "AGGREGATE ag(int)",
  },
  {
    descriptions: ["type ty", "type ty[]"],
    holder: (db) => db.enums?.find((item) => item.name === "ty")?.options,
    member: "TYPE ty",
  },
  {
    descriptions: ["type comp", "type comp[]"],
    holder: (db) => db.types?.find((item) => item.name === "comp")?.definition,
    member: "TYPE comp",
  },
  {
    descriptions: ["type dm", "type dm[]"],
    holder: (db) => db.domains?.find((item) => item.name === "dm")?.definition,
    member: "TYPE dm",
  },
  {
    descriptions: ["type dm", "type dm[]"],
    holder: (db) => db.domains?.find((item) => item.name === "dm")?.definition,
    member: "DOMAIN dm",
  },
  {
    descriptions: ["collation co"],
    holder: (db) => db.collations?.find((item) => item.name === "co")?.definition,
    member: "COLLATION co",
  },
  {
    descriptions: ["event trigger et"],
    holder: (db) =>
      db.eventTriggers?.find((item) => item.name === "et")?.definition as
        | Readonly<Record<string, unknown>>
        | undefined,
    member: "EVENT TRIGGER et",
  },
];

/** The objects of the catalog kinds (ADR 0073 Decision 2.7), with the two extensions and a schema. */
export const catalogBase = `CREATE SCHEMA s;
CREATE EXTENSION citext; CREATE EXTENSION hstore;
CREATE TYPE obj_enum AS ENUM ('a');
CREATE CAST (obj_enum AS int) WITH INOUT;
CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler;
CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8;
CREATE FOREIGN DATA WRAPPER obj_fdw;
CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw;
CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv;
CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int);
CREATE OPERATOR FAMILY obj_opf USING btree;
CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree FAMILY obj_opf AS OPERATOR 1 <;
CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler;
CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype);
CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize);
CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple);
CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default);
CREATE FUNCTION obj_from_sql(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE FUNCTION obj_to_sql(internal) RETURNS int LANGUAGE internal IMMUTABLE STRICT AS 'int4recv';
CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal));
`;

type Bag = Readonly<Record<string, unknown>> | undefined;

/** One object of each catalog kind: what follows `ALTER EXTENSION e ADD`, and where the key lands. */
export const catalogCases: readonly {
  /** A statement that drops the object. */
  readonly drop: string;
  readonly holder: (database: DatabaseSchema) => Bag;
  /** `pg_describe_object` of the member. */
  readonly label: string;
  readonly member: string;
}[] = [
  {
    drop: "DROP ACCESS METHOD obj_am",
    holder: (db) => db.accessMethods?.find((item) => item.name === "obj_am")?.definition,
    label: "access method obj_am",
    member: "ACCESS METHOD obj_am",
  },
  {
    drop: "DROP CAST (obj_enum AS int)",
    holder: (db) => db.casts?.[0]?.definition,
    label: "cast from obj_enum to integer",
    member: "CAST (obj_enum AS int)",
  },
  {
    drop: "DROP CONVERSION obj_conv",
    holder: (db) => db.conversions?.find((item) => item.name === "obj_conv")?.definition,
    label: "conversion obj_conv",
    member: "CONVERSION obj_conv",
  },
  {
    drop: "DROP FOREIGN DATA WRAPPER obj_fdw CASCADE",
    holder: (db) => db.foreignData?.find((item) => item.kind === "foreignDataWrapper")?.definition,
    label: "foreign-data wrapper obj_fdw",
    member: "FOREIGN DATA WRAPPER obj_fdw",
  },
  {
    drop: "DROP FOREIGN TABLE obj_ft",
    holder: (db) => db.tables.find((item) => item.name === "obj_ft")?.options,
    label: "foreign table obj_ft",
    member: "FOREIGN TABLE obj_ft",
  },
  {
    drop: "DROP OPERATOR === (int, int)",
    holder: (db) => db.operators?.[0]?.definition,
    label: "operator ===(integer,integer)",
    member: "OPERATOR === (int, int)",
  },
  {
    drop: "DROP OPERATOR CLASS obj_opc USING btree",
    holder: (db) =>
      db.operatorFamilies?.find((item) => item.identity.name === "obj_opf")?.classes?.[0]
        ?.definition,
    label: "operator class obj_opc for access method btree",
    member: "OPERATOR CLASS obj_opc USING btree",
  },
  {
    drop: "DROP OPERATOR FAMILY obj_opf USING btree",
    holder: (db) =>
      db.operatorFamilies?.find((item) => item.identity.name === "obj_opf")?.definition,
    label: "operator family obj_opf for access method btree",
    member: "OPERATOR FAMILY obj_opf USING btree",
  },
  {
    drop: "DROP LANGUAGE obj_lang",
    holder: (db) => db.languages?.find((item) => item.name === "obj_lang")?.definition,
    label: "language obj_lang",
    member: "LANGUAGE obj_lang",
  },
  {
    drop: "DROP LANGUAGE obj_lang",
    holder: (db) => db.languages?.find((item) => item.name === "obj_lang")?.definition,
    label: "language obj_lang",
    member: "PROCEDURAL LANGUAGE obj_lang",
  },
  {
    drop: "DROP SERVER obj_srv CASCADE",
    holder: (db) => db.foreignData?.find((item) => item.kind === "server")?.definition,
    label: "server obj_srv",
    member: "SERVER obj_srv",
  },
  {
    drop: "DROP TEXT SEARCH CONFIGURATION obj_cfg",
    holder: (db) => db.textSearch?.find((item) => item.kind === "configuration")?.definition,
    label: "text search configuration obj_cfg",
    member: "TEXT SEARCH CONFIGURATION obj_cfg",
  },
  {
    drop: "DROP TEXT SEARCH DICTIONARY obj_dict",
    holder: (db) => db.textSearch?.find((item) => item.kind === "dictionary")?.definition,
    label: "text search dictionary obj_dict",
    member: "TEXT SEARCH DICTIONARY obj_dict",
  },
  {
    drop: "DROP TEXT SEARCH PARSER obj_prs",
    holder: (db) => db.textSearch?.find((item) => item.kind === "parser")?.definition,
    label: "text search parser obj_prs",
    member: "TEXT SEARCH PARSER obj_prs",
  },
  {
    drop: "DROP TEXT SEARCH TEMPLATE obj_tmpl",
    holder: (db) => db.textSearch?.find((item) => item.kind === "template")?.definition,
    label: "text search template obj_tmpl",
    member: "TEXT SEARCH TEMPLATE obj_tmpl",
  },
  {
    drop: "DROP TRANSFORM FOR int LANGUAGE plpgsql",
    holder: (db) => db.transforms?.[0]?.definition,
    label: "transform for integer language plpgsql",
    member: "TRANSFORM FOR int LANGUAGE plpgsql",
  },
];
