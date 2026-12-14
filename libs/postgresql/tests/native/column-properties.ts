// Column STORAGE, COMPRESSION, SET STATISTICS and the attribute options (ADR 0056 Decision 2,
// PGT-04): the replay, written back by `fromDatabaseSchema`, gives PostgreSQL's catalog after each
// form; the refusals carry PostgreSQL's messages; the type storage table matches `pg_type`; the
// locks match `pg_locks`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { CostItem, SchemaDiffError } from "@uncutsql/core";

import { typesWithoutArray } from "../../src/codecs/builtin-type-names.ts";
import { dialect } from "../../src/index.ts";
import { typeStorage } from "../../src/model/column-properties.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** The columns of table `t` as the snapshot reports their properties. */
const propertiesOf = async (client: Parameters<typeof catalogSnapshot>[0]) =>
  (await catalogSnapshot(client)).columns
    .map((row) => row as Record<string, unknown>)
    .filter((row) => row["relation"] === "t")
    .map(({ compression, name, options, statistics, storage }) => ({
      compression,
      name,
      options,
      statistics,
      storage,
    }));

const none = { compression: null, options: null, statistics: null, storage: null };

/** Each form, with the properties PostgreSQL's catalog shows for the columns of `t` it changes. */
const forms: readonly (readonly [
  name: string,
  sql: string,
  expected: readonly Record<string, unknown>[],
])[] = [
  [
    "STORAGE and COMPRESSION in CREATE TABLE",
    'CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz COLLATE "C" NOT NULL, b text STORAGE EXTERNAL, c text COMPRESSION pglz, d numeric STORAGE PLAIN)',
    [
      { ...none, compression: "p", name: "a", storage: "m" },
      { ...none, name: "b", storage: "e" },
      { ...none, compression: "p", name: "c" },
      { ...none, name: "d", storage: "p" },
    ],
  ],
  [
    "the defaults are absent",
    "CREATE TABLE t (a text STORAGE EXTENDED COMPRESSION default, b integer STORAGE DEFAULT, c numeric STORAGE MAIN, d integer[] STORAGE extended, e text STORAGE DEFAULT)",
    ["a", "b", "c", "d", "e"].map((name) => ({ ...none, name })),
  ],
  [
    "STORAGE and COMPRESSION in ADD COLUMN",
    "CREATE TABLE t (a integer);\nALTER TABLE t ADD COLUMN b text STORAGE MAIN COMPRESSION pglz NOT NULL, ADD COLUMN IF NOT EXISTS c text STORAGE EXTERNAL",
    [
      { ...none, name: "a" },
      { ...none, compression: "p", name: "b", storage: "m" },
      { ...none, name: "c", storage: "e" },
    ],
  ],
  [
    "SET STORAGE and SET COMPRESSION",
    "CREATE TABLE t (a text, b text STORAGE MAIN COMPRESSION pglz);\nALTER TABLE t ALTER a SET STORAGE EXTERNAL, ALTER a SET COMPRESSION pglz, ALTER b SET STORAGE DEFAULT, ALTER b SET COMPRESSION default",
    [
      { ...none, compression: "p", name: "a", storage: "e" },
      { ...none, name: "b" },
    ],
  ],
  [
    "SET STATISTICS",
    "CREATE TABLE t (a text, b text, c text, d text);\nALTER TABLE t ALTER a SET STATISTICS 50, ALTER b SET STATISTICS 0, ALTER c SET STATISTICS 10001, ALTER d SET STATISTICS 7;\nALTER TABLE t ALTER d SET STATISTICS DEFAULT",
    [
      { ...none, name: "a", statistics: 50 },
      { ...none, name: "b", statistics: 0 },
      { ...none, name: "c", statistics: 10000 },
      { ...none, name: "d" },
    ],
  ],
  [
    "SET STATISTICS -1 is the default",
    "CREATE TABLE t (a text);\nALTER TABLE t ALTER a SET STATISTICS 5;\nALTER TABLE t ALTER a SET STATISTICS -1",
    [{ ...none, name: "a" }],
  ],
  [
    "SET (…) and RESET (…)",
    "CREATE TABLE t (a text, b text);\nALTER TABLE t ALTER a SET (n_distinct = 100, n_distinct_inherited = -0.5), ALTER b SET (n_distinct = .5);\nALTER TABLE t ALTER a SET (n_distinct = +0010), ALTER b RESET (n_distinct, nope, foo.nope)",
    [
      { ...none, name: "a", options: ["n_distinct=10", "n_distinct_inherited=-0.5"] },
      { ...none, name: "b" },
    ],
  ],
  [
    "ALTER COLUMN … TYPE resets storage and compression and keeps statistics and options",
    'CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz, b integer, c text STORAGE EXTERNAL);\nALTER TABLE t ALTER a SET STATISTICS 50, ALTER a SET (n_distinct = 3), ALTER b SET STATISTICS 7, ALTER c SET COMPRESSION pglz;\nALTER TABLE t ALTER a TYPE varchar(10), ALTER b TYPE bigint, ALTER c TYPE text COLLATE "C"',
    [
      { ...none, name: "a", options: ["n_distinct=3"], statistics: 50 },
      { ...none, name: "b", statistics: 7 },
      { ...none, name: "c" },
    ],
  ],
  [
    "a type change to a plain type and back",
    "CREATE TABLE t (a text STORAGE MAIN COMPRESSION pglz);\nALTER TABLE t ALTER a TYPE integer USING length(a);\nALTER TABLE t ALTER a TYPE text USING a::text",
    [{ ...none, name: "a" }],
  ],
  [
    "the actions of one statement apply in PostgreSQL's pass order",
    "CREATE TABLE t (a integer, b text);\nALTER TABLE t ALTER a SET STORAGE MAIN, ALTER a TYPE text USING a::text, ADD COLUMN c text, ALTER c SET STORAGE EXTERNAL, ALTER b SET STATISTICS 9",
    [
      { ...none, name: "a", storage: "m" },
      { ...none, name: "b", statistics: 9 },
      { ...none, name: "c", storage: "e" },
    ],
  ],
  [
    "a serial and a generated column",
    "CREATE TABLE t (a serial STORAGE PLAIN, b text GENERATED ALWAYS AS ('x') STORED);\nALTER TABLE t ALTER a SET STATISTICS 3, ALTER b SET STORAGE EXTERNAL",
    [
      { ...none, name: "a", statistics: 3 },
      { ...none, name: "b", storage: "e" },
    ],
  ],
];

/** The refusals: the statement the server refuses, after the setup it needs. */
const refusals: readonly (readonly [name: string, setup: string, sql: string])[] = [
  ["STORAGE MAIN on an integer", "", "CREATE TABLE t (a integer STORAGE MAIN)"],
  [
    "STORAGE EXTERNAL on an enum",
    "CREATE TYPE mood AS ENUM ('a')",
    "CREATE TABLE t (a mood STORAGE EXTERNAL)",
  ],
  ["an unknown storage", "", "CREATE TABLE t (a text STORAGE nope)"],
  ["a quoted storage with a space", "", 'CREATE TABLE t (a text STORAGE "x y")'],
  ["COMPRESSION on an integer", "", "CREATE TABLE t (a integer COMPRESSION pglz)"],
  ["an unknown compression", "", "CREATE TABLE t (a text COMPRESSION nope)"],
  ["a compression method in capitals, quoted", "", 'CREATE TABLE t (a text COMPRESSION "PGLZ")'],
  ["an unknown storage on an integer", "", "CREATE TABLE t (a integer STORAGE nope)"],
  [
    "ADD COLUMN with a plain type and STORAGE",
    "CREATE TABLE t (b text)",
    "ALTER TABLE t ADD COLUMN a bigint STORAGE EXTERNAL",
  ],
  [
    "ADD COLUMN with COMPRESSION on a plain type",
    "CREATE TABLE t (b text)",
    "ALTER TABLE t ADD COLUMN a uuid COMPRESSION pglz",
  ],
  [
    "SET STORAGE on an integer",
    "CREATE TABLE t (a integer)",
    "ALTER TABLE t ALTER a SET STORAGE MAIN",
  ],
  [
    "SET STORAGE with an unknown name",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET STORAGE nope",
  ],
  [
    "SET COMPRESSION on an integer",
    "CREATE TABLE t (a integer)",
    "ALTER TABLE t ALTER a SET COMPRESSION pglz",
  ],
  [
    "SET COMPRESSION with an unknown name",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET COMPRESSION nope",
  ],
  ["SET STATISTICS below -1", "CREATE TABLE t (a text)", "ALTER TABLE t ALTER a SET STATISTICS -2"],
  [
    "an unknown attribute option",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (nope = 1)",
  ],
  ["a namespace", "CREATE TABLE t (a text)", "ALTER TABLE t ALTER a SET (toast.n_distinct = 1)"],
  [
    "an option below its range",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (n_distinct = -2)",
  ],
  [
    "an option that is infinite",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (n_distinct = 'inf')",
  ],
  [
    "an option that is not a number",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (n_distinct = abc)",
  ],
  ["an option with no value", "CREATE TABLE t (a text)", "ALTER TABLE t ALTER a SET (n_distinct)"],
  [
    "an option that overflows",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (n_distinct = 1e400)",
  ],
  [
    "an option given twice",
    "CREATE TABLE t (a text)",
    "ALTER TABLE t ALTER a SET (n_distinct = 1, n_distinct = 2)",
  ],
  ["RESET with a value", "CREATE TABLE t (a text)", "ALTER TABLE t ALTER a RESET (n_distinct = 1)"],
];

/** The built-in types of the typstorage table, as written in a column definition. */
const builtinTypes = [
  "smallint",
  "integer",
  "bigint",
  "real",
  "double precision",
  "numeric",
  "numeric(10, 2)",
  "boolean",
  "text",
  "bytea",
  "uuid",
  "json",
  "jsonb",
  "date",
  "varchar",
  "varchar(5)",
  "char(3)",
  "time",
  "timetz",
  "timestamp",
  "timestamptz",
  "interval",
  "int4range",
  "int8range",
  "numrange",
  "tsrange",
  "tstzrange",
  "daterange",
  "int4multirange",
  "int8multirange",
  "nummultirange",
  "tsmultirange",
  "tstzmultirange",
  "datemultirange",
  "tsvector",
  "bpchar",
  '"char"',
  "name",
  "money",
  "bit(8)",
  "bit varying(8)",
  "point",
  "line",
  "lseg",
  "box",
  "path",
  "polygon",
  "circle",
  "inet",
  "cidr",
  "macaddr",
  "macaddr8",
  "tsquery",
  "xml",
  "jsonpath",
  "oid",
  "regclass",
  "regtype",
  "xid",
  "xid8",
  "cid",
  "tid",
  "pg_lsn",
  "pg_snapshot",
  "txid_snapshot",
  "aclitem",
  "gtsvector",
  "int2vector",
  "oidvector",
  "pg_node_tree",
  "pg_ndistinct",
  "pg_dependencies",
  "pg_mcv_list",
  "pg_brin_bloom_summary",
  "pg_brin_minmax_multi_summary",
  "refcursor",
  "pg_class",
];

const labelOf = (item: CostItem) =>
  item._tag === "Lock" ? `lock ${item.mode}` : item._tag.toLowerCase();

export const columnPropertiesTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, expected] of forms) {
    native(
      `column properties: ${name}, replayed and written back, give the catalog of the SQL`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(sql);
          const direct = await catalogSnapshot(client);
          assert.deepEqual(await propertiesOf(client), expected);
          const written = await throughModel(sql);
          await server.withDatabase(async (other) => {
            await other.query(written);
            assert.deepEqual(await catalogSnapshot(other), direct, written);
          });
        }),
    );
  }

  for (const [name, setup, sql] of refusals) {
    native(`column properties: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        if (setup !== "") {
          await client.query(setup);
        }
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} was accepted`),
          (error: unknown) => error,
        )) as { code: string; message: string };
        assert.ok(["22023", "0A000", "42601"].includes(refusal.code), refusal.code);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${setup};\n${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          ["IncompatibleChange"],
          sql,
        );
        assert.ok(
          error.diagnostics[0]!.message.includes(refusal.message),
          `${error.diagnostics[0]!.message} lacks ${refusal.message}`,
        );
      }),
    );
  }

  native("column properties: the default storage of each type is the pg_type one", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE EXTENSION citext; CREATE EXTENSION hstore;");
      await client.query("CREATE EXTENSION pg_trgm; CREATE EXTENSION btree_gist;");
      await client.query("CREATE TYPE mood AS ENUM ('a', 'b')");
      const extensions = ["citext", "hstore", "gtrgm", "gbtreekey4", "gbtreekey_var", "ghstore"];
      const types = [
        ...builtinTypes,
        ...builtinTypes
          .filter((type) => !typesWithoutArray.includes(type))
          .map((type) => `${type.replace(/\(.*\)/, "")}[]`),
        "mood",
        "mood[]",
        ...extensions,
        ...extensions.map((type) => `${type}[]`),
      ];
      const columns = types.map((type, index) => `c${index} ${type}`).join(", ");
      const sql =
        "CREATE EXTENSION citext; CREATE EXTENSION hstore; CREATE EXTENSION pg_trgm; CREATE EXTENSION btree_gist;\n" +
        `CREATE TYPE mood AS ENUM ('a', 'b');\nCREATE TABLE t (${columns})`;
      await client.query(`CREATE TABLE t (${columns})`);
      const model = await Effect.runPromise(replay(sql));
      const found = (
        await client.query(
          "SELECT attname AS name, upper(CASE attstorage WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL' WHEN 'm' THEN 'MAIN' ELSE 'EXTENDED' END) AS storage FROM pg_attribute WHERE attrelid = 't'::regclass AND attnum > 0 ORDER BY attnum",
        )
      ).rows as { name: string; storage: string }[];
      const table = model.tables.find((item) => item.name === "t")!;
      assert.equal(found.length, types.length);
      for (const [index, row] of found.entries()) {
        const column = table.columns[index]!;
        assert.equal(
          typeStorage(column.dataType as never),
          row.storage,
          `${types[index]}: ${JSON.stringify(column.dataType)}`,
        );
      }
    }),
  );

  native("column properties: the lock levels and the costs match the server", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a text)");
      await client.query("BEGIN");
      const actions: readonly (readonly [
        string,
        "AccessExclusiveLock" | "ShareUpdateExclusiveLock",
      ])[] = [
        ["ALTER a SET STORAGE EXTERNAL", "AccessExclusiveLock"],
        ["ALTER a SET COMPRESSION pglz", "AccessExclusiveLock"],
        ["ALTER a SET STATISTICS 10", "ShareUpdateExclusiveLock"],
        ["ALTER a SET (n_distinct = 2)", "ShareUpdateExclusiveLock"],
        ["ALTER a RESET (n_distinct)", "ShareUpdateExclusiveLock"],
      ];
      const costs = await Effect.runPromise(
        Effect.flatMap(
          dialect.parse(
            `CREATE TABLE t (a text);\n${actions.map(([action]) => `ALTER TABLE t ${action}`).join(";\n")}`,
          ),
          (ast) => dialect.toDataFlow!(ast),
        ),
      );
      for (const [index, [action, mode]] of actions.entries()) {
        await client.query("SAVEPOINT s");
        await client.query(`ALTER TABLE t ${action}`);
        const held = (
          await client.query(
            "SELECT mode FROM pg_locks WHERE relation = 't'::regclass AND pid = pg_backend_pid()",
          )
        ).rows.map((row: { mode: string }) => row.mode);
        assert.deepEqual(held, [mode], action);
        assert.deepEqual(
          (costs[index + 1]!.costs ?? []).map(labelOf),
          mode === "AccessExclusiveLock" ? ["lock ACCESS EXCLUSIVE"] : [],
          action,
        );
        await client.query("ROLLBACK TO s");
      }
      await client.query("ROLLBACK");
    }),
  );
};
