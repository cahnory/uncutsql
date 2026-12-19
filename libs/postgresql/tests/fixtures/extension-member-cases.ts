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
