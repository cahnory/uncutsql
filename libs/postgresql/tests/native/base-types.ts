// Base types (ADR 0057 Decision 5.6): the refusals carry PostgreSQL's messages and a base type that
// completes a shell replays and writes back to the same `pg_type` row. The functions are created
// on the engine (`LANGUAGE internal` aliases) and declared in the replayed document. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

/** The functions of the type `bt`, in the schema `ext` that the replayed document does not manage. */
export const functions = `CREATE FUNCTION ext.bt_in(cstring) RETURNS bt AS 'int4in' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_in3(cstring, oid, integer) RETURNS bt AS 'int4in' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_out(bt) RETURNS cstring AS 'int4out' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_recv(internal) RETURNS bt AS 'int4recv' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_send(bt) RETURNS bytea AS 'int4send' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_an(internal) RETURNS boolean AS 'array_typanalyze' LANGUAGE internal STRICT;
CREATE FUNCTION ext.bt_tin(cstring[]) RETURNS integer AS 'varchartypmodin' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_tout(integer) RETURNS cstring AS 'varchartypmodout' LANGUAGE internal IMMUTABLE STRICT;
CREATE FUNCTION ext.bt_sub(internal) RETURNS internal AS 'array_subscript_handler' LANGUAGE internal IMMUTABLE STRICT;
`;

/** What the engine holds before a statement: the schema, the shell type and the functions. */
export const engine = `CREATE SCHEMA ext;\nCREATE TYPE bt;\n${functions}`;

/** What the replayed document declares in their place. */
export const declarations = `CREATE TYPE bt;
DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_in3(cstring, oid, integer) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
DECLARE EXTERNAL FUNCTION ext.bt_recv(internal) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_send(bt) RETURNS bytea;
DECLARE EXTERNAL FUNCTION ext.bt_an(internal) RETURNS boolean;
DECLARE EXTERNAL FUNCTION ext.bt_tin(cstring[]) RETURNS integer;
DECLARE EXTERNAL FUNCTION ext.bt_tout(integer) RETURNS cstring;
DECLARE EXTERNAL FUNCTION ext.bt_sub(internal) RETURNS internal;
`;

export const io = "INPUT = ext.bt_in, OUTPUT = ext.bt_out";

/** What PostgreSQL refuses, with the code and the text of the diagnostic that the replay gives. */
const refusals: readonly {
  readonly code: string;
  /** What PostgreSQL's message contains. */
  readonly contains: string;
  /** What the message of the replay contains instead, where it is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  /** The SQLSTATE of PostgreSQL. */
  readonly state: string;
}[] = [
  {
    code: "IncompatibleChange",
    contains: "type input function must be specified",
    sql: "CREATE TYPE bt (OUTPUT = ext.bt_out)",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "type output function must be specified",
    sql: "CREATE TYPE bt (INPUT = ext.bt_in)",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "type modifier output function is useless without a type modifier input function",
    sql: `CREATE TYPE bt (${io}, TYPMOD_OUT = ext.bt_tout)`,
    state: "42P17",
  },
  {
    code: "UndeclaredFunction",
    contains: "function nope(cstring) does not exist",
    sql: "CREATE TYPE bt (INPUT = nope, OUTPUT = ext.bt_out)",
    state: "42883",
  },
  {
    code: "IncompatibleChange",
    contains: "type input function int4in must return type bt",
    sql: "CREATE TYPE bt (INPUT = int4in, OUTPUT = ext.bt_out)",
    state: "42P17",
  },
  {
    code: "UndeclaredFunction",
    contains: "function int4out(bt) does not exist",
    sql: "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = int4out)",
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function ext.bt_in(internal) does not exist",
    sql: `CREATE TYPE bt (${io}, RECEIVE = ext.bt_in)`,
    state: "42883",
  },
  {
    code: "IncompatibleChange",
    contains: "type receive function int4recv must return type bt",
    sql: `CREATE TYPE bt (${io}, RECEIVE = int4recv)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "type send function ext.bt_out must return type bytea",
    sql: `CREATE TYPE bt (${io}, SEND = ext.bt_out)`,
    state: "42P17",
  },
  {
    code: "UndeclaredFunction",
    contains: "function ext.bt_out(internal) does not exist",
    sql: `CREATE TYPE bt (${io}, ANALYZE = ext.bt_out)`,
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function ext.bt_tout(cstring[]) does not exist",
    sql: `CREATE TYPE bt (${io}, TYPMOD_IN = ext.bt_tout)`,
    state: "42883",
  },
  {
    code: "UndeclaredFunction",
    contains: "function ext.bt_in(integer) does not exist",
    sql: `CREATE TYPE bt (${io}, TYPMOD_IN = ext.bt_tin, TYPMOD_OUT = ext.bt_in)`,
    state: "42883",
  },
  {
    code: "IncompatibleChange",
    contains: "type subscripting function ext.bt_an must return type internal",
    sql: `CREATE TYPE bt (${io}, SUBSCRIPT = ext.bt_an)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: 'alignment "x" not recognized',
    sql: `CREATE TYPE bt (${io}, ALIGNMENT = x)`,
    state: "22023",
  },
  {
    code: "IncompatibleChange",
    contains: 'storage "x" not recognized',
    sql: `CREATE TYPE bt (${io}, STORAGE = x)`,
    state: "22023",
  },
  {
    code: "IncompatibleChange",
    contains: 'invalid type category "é": must be simple ASCII',
    sql: `CREATE TYPE bt (${io}, CATEGORY = 'é')`,
    state: "22023",
  },
  {
    code: "IncompatibleChange",
    contains: "invalid type internal size 0",
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = 0)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "invalid type internal size -5",
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = -5)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "fixed-size types must have storage PLAIN",
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = 4, STORAGE = main)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "internal size 3 is invalid for passed-by-value type",
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = 3, PASSEDBYVALUE)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: 'alignment "c" is invalid for passed-by-value type of size 4',
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = char)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "internal size -1 is invalid for passed-by-value type",
    sql: `CREATE TYPE bt (${io}, PASSEDBYVALUE)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: 'alignment "c" is invalid for variable-length type',
    sql: `CREATE TYPE bt (${io}, ALIGNMENT = char)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: 'alignment "i" is invalid for variable-length type',
    sql: `CREATE TYPE bt (${io}, INTERNALLENGTH = -2)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "user-defined types cannot use subscripting function array_subscript_handler",
    sql: `CREATE TYPE bt (${io}, SUBSCRIPT = array_subscript_handler)`,
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "element type cannot be specified without a subscripting function",
    sql: `CREATE TYPE bt (${io}, ELEMENT = integer)`,
    state: "22023",
  },
  {
    code: "UndeclaredType",
    contains: 'type "bt" is only a shell',
    sql: `CREATE TYPE bt (${io}, LIKE = bt)`,
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "nope" does not exist',
    replayed: "nope",
    sql: `CREATE TYPE bt (${io}, LIKE = nope)`,
    state: "42704",
  },
  {
    code: "UndeclaredType",
    contains: 'type "other" does not exist',
    sql: `CREATE TYPE other (${io})`,
    state: "42710",
  },
  {
    code: "DuplicateType",
    contains: 'type "bt" already exists',
    sql: `CREATE TYPE bt (${io}); CREATE TYPE bt (${io})`,
    state: "42710",
  },
];

/** Bases that complete the shell, with what they leave in `pg_type`. */
const roundTrips: readonly (readonly [string, string])[] = [
  [
    "every property",
    `CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, RECEIVE = ext.bt_recv, SEND = ext.bt_send,
      TYPMOD_IN = ext.bt_tin, TYPMOD_OUT = ext.bt_tout, ANALYZE = ext.bt_an, SUBSCRIPT = ext.bt_sub,
      INTERNALLENGTH = 16, ALIGNMENT = double, STORAGE = plain, CATEGORY = 'N', PREFERRED,
      DEFAULT = '0', ELEMENT = integer, DELIMITER = ';', COLLATABLE)`,
  ],
  [
    "the defaults written out",
    `CREATE TYPE bt (${io}, INTERNALLENGTH = VARIABLE, PASSEDBYVALUE = false, ALIGNMENT = int4,
      STORAGE = plain, CATEGORY = 'U', PREFERRED = false, DELIMITER = ',', COLLATABLE = false)`,
  ],
  ["a variable-length type", `CREATE TYPE bt (${io}, STORAGE = extended, ALIGNMENT = double)`],
  ["a type passed by value", `CREATE TYPE bt (${io}, INTERNALLENGTH = 4, PASSEDBYVALUE)`],
  [
    "a type of one byte",
    `CREATE TYPE bt (${io}, INTERNALLENGTH = 1, PASSEDBYVALUE, ALIGNMENT = char)`,
  ],
  ["a string like cstring", `CREATE TYPE bt (${io}, INTERNALLENGTH = -2, ALIGNMENT = char)`],
  ["three-argument functions", `CREATE TYPE bt (INPUT = ext.bt_in3, OUTPUT = ext.bt_out)`],
  ["a type like another", `CREATE TYPE bt (${io}, LIKE = text)`],
  [
    "a type like another with a property of its own",
    `CREATE TYPE bt (${io}, LIKE = text, STORAGE = main, ALIGNMENT = int4)`,
  ],
  [
    "a fixed-length type with an element",
    `CREATE TYPE bt (${io}, INTERNALLENGTH = 8, ELEMENT = integer)`,
  ],
  [
    "built-in analyze and subscript functions",
    `CREATE TYPE bt (${io}, ANALYZE = array_typanalyze, SUBSCRIPT = jsonb_subscript_handler, ELEMENT = integer)`,
  ],
];

export const strip = (text: string): string => text.replace(/^DECLARE EXTERNAL\b[^;]*;/gim, "");

export const baseTypesTests = (native: Native, server: NativeServer): void => {
  for (const { code, contains, replayed, sql, state } of refusals) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        await client.query(engine);
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const found = await diagnosticsOf(`${declarations}${sql};`);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(replayed ?? contains), found[0]!.message);
      }),
    );
  }

  for (const [name, definition] of roundTrips) {
    native(`a base type with ${name} replays and writes back to the same pg_type row`, () =>
      server.withDatabase(async (client) => {
        const table = "CREATE TABLE t (a bt, b bt[]);";
        await client.query(`${engine}${definition};${table}`);
        const expected = await catalogSnapshot(client);
        const base = expected.types.find((type) => (type as { kind?: string }).kind === "b");
        assert.ok(base !== undefined, "the base type is in the catalog");
        // The functions need the shell, which the written document creates first.
        const written = fromModel(`${declarations}${definition};${table}`);
        const [head, rest] = written.split(/^(?=CREATE TYPE public\.bt \()/m);
        assert.ok(rest !== undefined, written);
        await server.withDatabase(async (other) => {
          await other.query(`CREATE SCHEMA ext;\n${strip(head!)}\n${functions}\n${strip(rest)}`);
          assert.deepEqual(await catalogSnapshot(other), expected);
        });
      }),
    );
  }

  native("the generated document of a base type reads back to itself", async () => {
    const written = fromModel(`${declarations}${roundTrips[0]![1]};`);
    assert.equal(fromModel(written), written);
  });
};
