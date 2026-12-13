// Sequence persistence and schema (ADR 0056 Decision 2.9, PGT-04-10): `ALTER SEQUENCE … SET LOGGED
// | UNLOGGED | SET SCHEMA`, the persistence of serial and owned sequences, and the two refusals of
// `SET SCHEMA`. The replay, written back by `fromDatabaseSchema`, gives `pg_class.relpersistence`
// and `relnamespace` of PostgreSQL 18. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

type Client = Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0];

/** Every sequence as `schema.name` with its `relpersistence`, of the user schemas. */
const sequencesOf = async (client: Client) =>
  (
    await client.query(
      `SELECT format('%s.%s', n.nspname, s.relname) AS sequence, s.relpersistence AS persistence
      FROM pg_class s JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE s.relkind = 'S' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      ORDER BY 1`,
    )
  ).rows.map((row: { persistence: string; sequence: string }) => [row.sequence, row.persistence]);

const identity = "GENERATED ALWAYS AS IDENTITY";

/** Each script, with the sequences and persistence PostgreSQL gives after it. */
const forms: readonly (readonly [
  name: string,
  sql: string,
  expected: readonly (readonly [string, string])[],
])[] = [
  [
    "SET UNLOGGED then SET LOGGED of a standalone sequence",
    "CREATE SEQUENCE a;\nCREATE SEQUENCE b;\nALTER SEQUENCE a SET UNLOGGED;\nALTER SEQUENCE b SET UNLOGGED;\nALTER SEQUENCE b SET LOGGED",
    [
      ["public.a", "u"],
      ["public.b", "p"],
    ],
  ],
  [
    "IF EXISTS before SET UNLOGGED and on a missing sequence",
    "CREATE SEQUENCE a;\nALTER SEQUENCE IF EXISTS a SET UNLOGGED;\nALTER SEQUENCE IF EXISTS missing SET LOGGED",
    [["public.a", "u"]],
  ],
  [
    "ALTER SEQUENCE options keep the persistence",
    "CREATE SEQUENCE a;\nALTER SEQUENCE a SET UNLOGGED;\nALTER SEQUENCE a INCREMENT BY 3",
    [["public.a", "u"]],
  ],
  [
    "SET LOGGED | UNLOGGED of an identity's sequence",
    `CREATE TABLE t (a int ${identity});\nCREATE UNLOGGED TABLE u (a int ${identity});\nALTER SEQUENCE t_a_seq SET UNLOGGED;\nALTER SEQUENCE u_a_seq SET LOGGED`,
    [
      ["public.t_a_seq", "u"],
      ["public.u_a_seq", "p"],
    ],
  ],
  [
    "SET SCHEMA of an unowned sequence, with IF EXISTS and a qualified name",
    "CREATE SCHEMA s;\nCREATE SEQUENCE a;\nCREATE SEQUENCE b;\nALTER SEQUENCE a SET SCHEMA s;\nALTER SEQUENCE IF EXISTS public.b SET SCHEMA s;\nALTER SEQUENCE IF EXISTS missing SET SCHEMA s",
    [
      ["s.a", "p"],
      ["s.b", "p"],
    ],
  ],
  [
    "SET SCHEMA of an unlogged sequence keeps its persistence, and its nextval default follows",
    "CREATE SCHEMA s;\nCREATE SEQUENCE a;\nALTER SEQUENCE a SET UNLOGGED;\nCREATE TABLE t (n bigint DEFAULT nextval('a'));\nALTER SEQUENCE a SET SCHEMA s",
    [["s.a", "u"]],
  ],
  [
    "serial of CREATE UNLOGGED TABLE and of ADD COLUMN on an unlogged table",
    "CREATE UNLOGGED TABLE t (a serial);\nCREATE UNLOGGED TABLE u (x int);\nALTER TABLE u ADD COLUMN b bigserial;\nCREATE TABLE v (c serial)",
    [
      ["public.t_a_seq", "u"],
      ["public.u_b_seq", "u"],
      ["public.v_c_seq", "p"],
    ],
  ],
  [
    "SET UNLOGGED and SET LOGGED of a table give its serial and OWNED BY sequences its persistence",
    "CREATE TABLE t (a serial, b int);\nCREATE SEQUENCE o OWNED BY t.b;\nCREATE SEQUENCE free;\nALTER TABLE t SET UNLOGGED;\nCREATE UNLOGGED TABLE u (a serial, b int);\nCREATE SEQUENCE p OWNED BY u.b;\nALTER TABLE u SET LOGGED",
    [
      ["public.free", "p"],
      ["public.o", "u"],
      ["public.p", "p"],
      ["public.t_a_seq", "u"],
      ["public.u_a_seq", "p"],
    ],
  ],
  [
    "OWNED BY a column of an unlogged table leaves the sequence's persistence",
    "CREATE UNLOGGED TABLE t (b int);\nCREATE SEQUENCE o OWNED BY t.b;\nCREATE SEQUENCE q;\nALTER SEQUENCE q OWNED BY t.b",
    [
      ["public.o", "p"],
      ["public.q", "p"],
    ],
  ],
  [
    "SET LOGGED of a logged table leaves an unlogged owned sequence alone",
    "CREATE TABLE t (a serial);\nALTER SEQUENCE t_a_seq SET UNLOGGED;\nALTER TABLE t SET LOGGED",
    [["public.t_a_seq", "u"]],
  ],
  [
    "a serial changed by itself, then SET UNLOGGED of an unlogged table",
    "CREATE UNLOGGED TABLE t (a serial);\nALTER SEQUENCE t_a_seq SET LOGGED;\nALTER TABLE t SET UNLOGGED",
    [["public.t_a_seq", "p"]],
  ],
  [
    "ADD COLUMN serial in the same statement as SET UNLOGGED",
    "CREATE TABLE t (x int);\nALTER TABLE t ADD COLUMN a serial, SET UNLOGGED",
    [["public.t_a_seq", "p"]],
  ],
  [
    "ADD COLUMN serial after SET UNLOGGED in the same statement",
    "CREATE TABLE t (x int);\nALTER TABLE t SET UNLOGGED, ADD COLUMN a serial",
    [["public.t_a_seq", "p"]],
  ],
];

/** The statements PostgreSQL refuses, after a setup, with the code and the replay's diagnostic. */
const refusals: readonly (readonly [
  name: string,
  setup: string,
  sql: string,
  code: string,
  diagnostic: string,
])[] = [
  [
    "SET SCHEMA of an identity's sequence",
    `CREATE SCHEMA s;\nCREATE TABLE t (a int ${identity})`,
    "ALTER SEQUENCE t_a_seq SET SCHEMA s",
    "0A000",
    "SequenceOwnerSchema",
  ],
  [
    "SET SCHEMA of a serial sequence",
    "CREATE SCHEMA s;\nCREATE TABLE t (a serial)",
    "ALTER SEQUENCE t_a_seq SET SCHEMA s",
    "0A000",
    "SequenceOwnerSchema",
  ],
  [
    "SET SCHEMA of a sequence a column owns",
    "CREATE SCHEMA s;\nCREATE TABLE t (a int);\nCREATE SEQUENCE o OWNED BY t.a",
    "ALTER SEQUENCE o SET SCHEMA s",
    "0A000",
    "SequenceOwnerSchema",
  ],
  [
    "SET SCHEMA into a schema that has a relation of that name",
    "CREATE SCHEMA s;\nCREATE SEQUENCE a;\nCREATE TABLE s.a (x int)",
    "ALTER SEQUENCE a SET SCHEMA s",
    "42P07",
    "RelationNameCollision",
  ],
  [
    "SET SCHEMA of a missing sequence without IF EXISTS",
    "CREATE SCHEMA s",
    "ALTER SEQUENCE missing SET SCHEMA s",
    "42P01",
    "UndeclaredSequence",
  ],
  [
    "SET UNLOGGED of a table that is not a sequence",
    "CREATE TABLE t (a int)",
    "ALTER SEQUENCE IF EXISTS t SET UNLOGGED",
    "42809",
    "NotASequence",
  ],
];

export const sequencePersistenceTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, expected] of forms) {
    native(`sequence persistence: ${name}, replayed and written back, as PostgreSQL`, () =>
      server.withDatabase(async (client) => {
        await client.query(sql);
        assert.deepEqual(await sequencesOf(client), expected, sql);
        const written = await throughModel(sql);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await sequencesOf(other), expected, written);
        });
      }),
    );
  }

  for (const [name, setup, sql, code, diagnostic] of refusals) {
    native(`sequence persistence: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; message: string };
        assert.equal(refusal.code, code, refusal.message);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup};\n${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [diagnostic],
          sql,
        );
        if (diagnostic === "SequenceOwnerSchema" || diagnostic === "RelationNameCollision") {
          assert.ok(
            error.diagnostics[0]!.message.includes(refusal.message),
            `${error.diagnostics[0]!.message} lacks ${refusal.message}`,
          );
        }
      }),
    );
  }
};
