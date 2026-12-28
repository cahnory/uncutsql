// Partitions in the driver (ADR 0056 Decisions 5.6 and 5.11, PGT-08-9): `inspectDatabase` reads
// partitioned tables, partitions, partitioned indexes and the clones of keys, foreign keys and row
// triggers into the model the replay of the same SQL builds; `extract` writes each partition in its
// own part; a baseline reads each table with `ONLY`; `DETACH … CONCURRENTLY` and
// `FINALIZE` are refused in the body before anything runs. The environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { readData } from "../src/compact.ts";
import { setUpTransaction } from "../src/connection.ts";
import { PostgresExecutionError } from "../src/error.ts";
import { inTransaction } from "../src/execution.ts";
import { applyMigrations, extract as extractOperation, inspectDatabase } from "../src/index.ts";
import { wholeObjects, wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const triggerFunction = `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN RETURN NEW; END $$;`;

const cases: readonly (readonly [name: string, sql: string])[] = [
  [
    "a list tree with a sub-partition and a DEFAULT partition",
    `CREATE TABLE pl (id integer NOT NULL, region text NOT NULL, note text DEFAULT 'n')
       PARTITION BY LIST (region);
     CREATE TABLE pl_eu PARTITION OF pl FOR VALUES IN ('fr', 'de');
     CREATE TABLE pl_us PARTITION OF pl (CONSTRAINT us_id CHECK (id > 0)) FOR VALUES IN ('us')
       PARTITION BY RANGE (id);
     CREATE TABLE pl_us_lo PARTITION OF pl_us FOR VALUES FROM (MINVALUE) TO (100);
     CREATE TABLE pl_us_hi PARTITION OF pl_us FOR VALUES FROM (100) TO (MAXVALUE);
     CREATE TABLE pl_other PARTITION OF pl DEFAULT`,
  ],
  [
    "a range tree with an expression, a collation and an operator class in the key",
    `CREATE TABLE pr (id bigint NOT NULL, label text NOT NULL, at date NOT NULL)
       PARTITION BY RANGE (at, id, lower(label) COLLATE "C" text_pattern_ops);
     CREATE TABLE pr_a PARTITION OF pr
       FOR VALUES FROM ('2024-01-01', 0, 'a') TO ('2025-01-01', 5, 'b');
     CREATE TABLE pr_b PARTITION OF pr
       FOR VALUES FROM ('2025-01-01', 5, 'b') TO ('2026-01-01', MAXVALUE, MAXVALUE)`,
  ],
  [
    "a hash tree with a sub-partition",
    `CREATE TABLE ph (id integer NOT NULL, tag text) PARTITION BY HASH (id);
     CREATE TABLE ph_0 PARTITION OF ph FOR VALUES WITH (MODULUS 2, REMAINDER 0)
       PARTITION BY HASH (id);
     CREATE TABLE ph_0_0 PARTITION OF ph_0 FOR VALUES WITH (MODULUS 4, REMAINDER 0);
     CREATE TABLE ph_0_2 PARTITION OF ph_0 FOR VALUES WITH (MODULUS 4, REMAINDER 2);
     CREATE TABLE ph_1 PARTITION OF ph FOR VALUES WITH (MODULUS 2, REMAINDER 1)`,
  ],
  [
    "partitioned indexes with derived and chosen names, ON ONLY and an attached index",
    `CREATE TABLE pi (id integer NOT NULL, grp integer NOT NULL, note text) PARTITION BY RANGE (id);
     CREATE TABLE pi_1 PARTITION OF pi FOR VALUES FROM (0) TO (10);
     CREATE TABLE pi_2 PARTITION OF pi FOR VALUES FROM (10) TO (20);
     CREATE INDEX ON pi (grp);
     CREATE UNIQUE INDEX pi_unique ON pi (id, note) WHERE note IS NOT NULL;
     CREATE INDEX pi_only ON ONLY pi (note);
     CREATE INDEX pi_1_note ON pi_1 (note);
     ALTER INDEX pi_only ATTACH PARTITION pi_1_note;
     CREATE TABLE pi_3 PARTITION OF pi FOR VALUES FROM (20) TO (30)`,
  ],
  [
    "cloned primary and unique keys, also onto a later partition and a sub-partition",
    `CREATE TABLE pk (id integer NOT NULL, region text NOT NULL, code text,
         CONSTRAINT pk_pkey PRIMARY KEY (id, region), UNIQUE (region, code, id))
       PARTITION BY LIST (region);
     CREATE TABLE pk_a PARTITION OF pk FOR VALUES IN ('a') PARTITION BY RANGE (id);
     CREATE TABLE pk_a_1 PARTITION OF pk_a FOR VALUES FROM (0) TO (10);
     CREATE TABLE pk_b PARTITION OF pk FOR VALUES IN ('b');
     ALTER TABLE pk ADD CONSTRAINT pk_code UNIQUE (region, id, code) DEFERRABLE INITIALLY DEFERRED;
     CREATE TABLE pk_c PARTITION OF pk FOR VALUES IN ('c')`,
  ],
  [
    "foreign keys from and to partitioned tables",
    `CREATE TABLE owner (id integer PRIMARY KEY);
     CREATE TABLE parent (id integer, owner_id integer NOT NULL, PRIMARY KEY (id))
       PARTITION BY RANGE (id);
     CREATE TABLE parent_1 PARTITION OF parent FOR VALUES FROM (0) TO (10);
     CREATE TABLE parent_2 PARTITION OF parent FOR VALUES FROM (10) TO (20);
     ALTER TABLE parent ADD CONSTRAINT parent_owner FOREIGN KEY (owner_id) REFERENCES owner (id)
       ON DELETE CASCADE DEFERRABLE;
     CREATE TABLE child (id integer PRIMARY KEY, parent_id integer REFERENCES parent (id));
     CREATE TABLE pchild (id integer, parent_id integer, PRIMARY KEY (id)) PARTITION BY HASH (id);
     CREATE TABLE pchild_0 PARTITION OF pchild FOR VALUES WITH (MODULUS 2, REMAINDER 0);
     CREATE TABLE pchild_1 PARTITION OF pchild FOR VALUES WITH (MODULUS 2, REMAINDER 1);
     ALTER TABLE pchild ADD CONSTRAINT pchild_parent FOREIGN KEY (parent_id) REFERENCES parent (id)
       NOT VALID`,
  ],
  [
    "cloned row triggers beside statement triggers and own triggers",
    `${triggerFunction}
     CREATE TABLE pt (id integer NOT NULL, v integer) PARTITION BY RANGE (id);
     CREATE TABLE pt_1 PARTITION OF pt FOR VALUES FROM (0) TO (10) PARTITION BY LIST (v);
     CREATE TABLE pt_1_a PARTITION OF pt_1 FOR VALUES IN (1);
     CREATE TABLE pt_2 PARTITION OF pt FOR VALUES FROM (10) TO (20);
     CREATE TRIGGER before_row BEFORE INSERT OR UPDATE OF v ON pt
       FOR EACH ROW EXECUTE FUNCTION touch();
     CREATE TRIGGER after_stmt AFTER DELETE ON pt FOR EACH STATEMENT EXECUTE FUNCTION touch();
     CREATE CONSTRAINT TRIGGER late AFTER INSERT ON pt DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION touch();
     CREATE TRIGGER own_row AFTER UPDATE ON pt_2 FOR EACH ROW EXECUTE FUNCTION touch();
     CREATE TABLE pt_3 PARTITION OF pt FOR VALUES FROM (20) TO (30)`,
  ],
  [
    "an attached table and a detached partition",
    `CREATE TABLE pa (id integer NOT NULL, note text, PRIMARY KEY (id)) PARTITION BY RANGE (id);
     CREATE TABLE pa_1 PARTITION OF pa FOR VALUES FROM (0) TO (10);
     CREATE TABLE pa_2 (note text, id integer NOT NULL, PRIMARY KEY (id));
     ALTER TABLE pa ATTACH PARTITION pa_2 FOR VALUES FROM (10) TO (20);
     CREATE TABLE pa_3 PARTITION OF pa FOR VALUES FROM (20) TO (30);
     ALTER TABLE pa DETACH PARTITION pa_3`,
  ],
];

/** The model `inspectDatabase` reads, in the canonical form of `canonicalDatabaseSchema`. */
const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await wholeScope(client);
  const read = await Effect.runPromise(inspectDatabase(client, scope));
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

/** The marks of the constraints of a table, which the canonical model leaves out for keys. */
const marks = (table: DatabaseTable) =>
  table.constraints
    .filter((item) => item.properties["inherited"] !== undefined)
    .map((item) => [
      item.kind,
      item.properties["inherited"] ?? 0,
      item.properties["local"] === true,
    ])
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

/** `model` without the names of the `NOT NULL` constraints taken from a parent, as `extract` compares. */
const unnamedInherited = (model: DatabaseSchema): DatabaseSchema => ({
  ...model,
  tables: model.tables.map((table) => ({
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map((item) => {
        if (item.kind !== "NotNull" || item.properties["inherited"] === undefined) {
          return item;
        }
        const { name: _name, ...properties } = item.properties;
        return { ...item, properties };
      }),
    })),
  })),
});

const assertSame = async (inspected: DatabaseSchema, replayed: DatabaseSchema) => {
  // What `inspectDatabase` returns is canonical already; the replayed model is made so.
  const read = unnamedInherited(inspected);
  const canonicalRead = read;
  const canonicalReplayed = await Effect.runPromise(canonicalDatabaseSchema(replayed));
  const diff = await Effect.runPromise(diffStructures(dialect, canonicalRead, canonicalReplayed));
  assert.deepEqual(diff.changes, []);
  const byName = (model: DatabaseSchema) =>
    Object.fromEntries(
      model.tables.map((table) => [
        table.name,
        {
          columns: table.columns,
          // The canonical model keeps the marks of a `CHECK` only; those of every constraint are
          // compared below.
          constraints: table.constraints.map(({ properties, ...item }) => {
            const { inherited: _inherited, local: _local, ...rest } = properties;
            return { ...item, properties: rest };
          }),
          indexes: table.indexes,
          options: table.options,
        },
      ]),
    );
  assert.deepEqual(byName(canonicalRead), byName(canonicalReplayed));
  assert.deepEqual(
    canonicalRead.triggers?.map((item) => [item.name, item.target.name, item.definition]),
    canonicalReplayed.triggers?.map((item) => [item.name, item.target.name, item.definition]),
  );
  const marksOf = (model: DatabaseSchema) =>
    Object.fromEntries(model.tables.map((table) => [table.name, marks(table)]));
  assert.deepEqual(marksOf(read), marksOf(replayed));
};

for (const [name, sql] of cases) {
  native(`inspect reads partitions like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await replayedModel(sql);
      assert.deepEqual(
        read.tables.map((table) => table.name).toSorted(),
        replayed.tables.map((table) => table.name).toSorted(),
      );
      await assertSame(read, replayed);
    }),
  );
}

native("inspect keeps a partition after its parent", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TABLE zz (a integer) PARTITION BY LIST (a);
      CREATE TABLE ab PARTITION OF zz FOR VALUES IN (1) PARTITION BY LIST (a);
      CREATE TABLE aa PARTITION OF ab FOR VALUES IN (1)`);
    const read = await inspectedModel(client);
    assert.deepEqual(
      read.tables.map((table) => table.name),
      ["zz", "ab", "aa"],
    );
  }),
);

native("a clone of a trigger in another state than enabled is refused", () =>
  server.withDatabase(async (client) => {
    await client.query(`${triggerFunction}
      CREATE TABLE pt (id integer) PARTITION BY RANGE (id);
      CREATE TABLE pt_1 PARTITION OF pt FOR VALUES FROM (0) TO (10);
      CREATE TRIGGER x BEFORE INSERT ON pt FOR EACH ROW EXECUTE FUNCTION touch();
      ALTER TABLE ONLY pt_1 DISABLE TRIGGER x`);
    await client.query("BEGIN");
    await Effect.runPromise(setUpTransaction(client));
    const outcome = await Effect.runPromiseExit(inspectDatabase(client, wholeObjects(["public"])));
    await client.query("COMMIT");
    assert.equal(outcome._tag, "Failure");
    assert.match(JSON.stringify(outcome), /disabled trigger public\.pt_1\.x/);
  }),
);

native("an unlogged partition is still refused as such", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TABLE up (id integer) PARTITION BY RANGE (id);
      CREATE UNLOGGED TABLE up_1 PARTITION OF up FOR VALUES FROM (0) TO (10)`);
    await client.query("BEGIN");
    await Effect.runPromise(setUpTransaction(client));
    const outcome = await Effect.runPromiseExit(inspectDatabase(client, wholeObjects(["public"])));
    await client.query("COMMIT");
    assert.equal(outcome._tag, "Failure");
    assert.match(JSON.stringify(outcome), /unlogged table public\.up_1/);
  }),
);

native("rows are read FROM ONLY: a partitioned table holds none, each partition its own", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE TABLE pd (a integer NOT NULL, b text) PARTITION BY RANGE (a);
      CREATE TABLE pd_1 PARTITION OF pd FOR VALUES FROM (0) TO (10);
      CREATE TABLE pd_2 PARTITION OF pd FOR VALUES FROM (10) TO (20);
      INSERT INTO pd VALUES (1, 'one'), (2, 'two'), (11, 'eleven')`);
    const data = await Effect.runPromise(inTransaction(client, () => readData(client, ["public"])));
    const rows = Object.fromEntries(data.tables.map((table) => [table.name, table.rows]));
    assert.deepEqual(rows, { "public.pd": "0", "public.pd_1": "2", "public.pd_2": "1" });
    assert.equal((await client.query("SELECT count(*)::int AS n FROM pd")).rows[0].n, 3);
  }),
);

const extractTree = `${triggerFunction}
  CREATE TABLE ex_owner (id integer PRIMARY KEY);
  CREATE TABLE ex_root (id integer NOT NULL, region text NOT NULL, owner_id integer,
      PRIMARY KEY (id, region)) PARTITION BY LIST (region);
  CREATE TABLE ex_b PARTITION OF ex_root FOR VALUES IN ('b') PARTITION BY RANGE (id);
  CREATE TABLE ex_b_lo PARTITION OF ex_b FOR VALUES FROM (0) TO (10);
  CREATE TABLE ex_b_hi PARTITION OF ex_b FOR VALUES FROM (10) TO (20);
  CREATE TABLE ex_a PARTITION OF ex_root FOR VALUES IN ('a', 'c');
  CREATE TABLE ex_z PARTITION OF ex_root DEFAULT;
  CREATE INDEX ON ex_root (owner_id);
  CREATE INDEX ex_root_region ON ONLY ex_root (region);
  CREATE INDEX ex_a_region ON ex_a (region);
  ALTER INDEX ex_root_region ATTACH PARTITION ex_a_region;
  CREATE INDEX ex_b_region ON ONLY ex_b (region);
  CREATE INDEX ex_b_lo_region ON ex_b_lo (region);
  ALTER INDEX ex_b_region ATTACH PARTITION ex_b_lo_region;
  ALTER INDEX ex_root_region ATTACH PARTITION ex_b_region;
  ALTER TABLE ex_root ADD FOREIGN KEY (owner_id) REFERENCES ex_owner (id);
  CREATE TRIGGER ex_touch BEFORE INSERT ON ex_root FOR EACH ROW EXECUTE FUNCTION touch();
  INSERT INTO ex_owner VALUES (1);
  INSERT INTO ex_root VALUES (1, 'a', 1), (2, 'b', 1), (12, 'b', 1), (3, 'x', NULL)`;

native("extract writes each partition in its own part, and it replays", () =>
  server.withDatabase(async (client) => {
    await client.query(extractTree);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extractOperation(url, { managedSchemas: ["public"] }));
    const paths = result.parts.map(({ path }) => path!.join("/"));
    assert.deepEqual(paths.toSorted(), [
      "5-functions",
      "6-tables/public/ex_a",
      "6-tables/public/ex_b",
      "6-tables/public/ex_b_hi",
      "6-tables/public/ex_b_lo",
      "6-tables/public/ex_owner",
      "6-tables/public/ex_root",
      "6-tables/public/ex_z",
      "7-partition-indexes/public/ex_root",
    ]);
    // Every parent is declared before its partitions, and the indexes follow the whole tree.
    for (const [before, after] of [
      ["ex_root", "ex_a"],
      ["ex_root", "ex_b"],
      ["ex_b", "ex_b_lo"],
      ["ex_b", "ex_b_hi"],
      ["ex_root", "ex_z"],
    ] as const) {
      assert.ok(
        paths.indexOf(`6-tables/public/${before}`) < paths.indexOf(`6-tables/public/${after}`),
        after,
      );
    }
    assert.equal(paths.at(-1), "7-partition-indexes/public/ex_root");
    const indexes = result.parts.find(({ path }) => path![0] === "7-partition-indexes")!.sql;
    assert.match(indexes, /CREATE INDEX ex_root_region ON ONLY public\.ex_root/i);
    assert.match(indexes, /CREATE INDEX ex_b_region ON ONLY public\.ex_b /i);
    await server.withDatabase(async (replayed) => {
      // The single file: the parts joined in `parts` order.
      await replayed.query(result.parts.map(({ sql }) => sql).join("\n"));
      assert.deepEqual(await inspectedModel(replayed), await inspectedModel(client));
    });
  }),
);

const setUp = `CREATE TABLE ap (id integer NOT NULL, note text) PARTITION BY RANGE (id);
CREATE TABLE ap_1 PARTITION OF ap FOR VALUES FROM (0) TO (10);
CREATE TABLE ap_2 (id integer NOT NULL, note text);`;

const migration = (...statements: string[]) =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id: 1,
    up: `BEGIN;\n${[setUp, ...statements].join("\n")}\nCOMMIT;\n`,
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length ? Effect.fail(new Error("Database schema differs")) : Effect.void,
  );

const desiredAfter = (file: { readonly sql: string }) =>
  Effect.runPromise(
    Effect.flatMap(dialect.parse(file.sql.replace(/^BEGIN;|COMMIT;\s*$/g, "")), (statements) =>
      dialect.toDatabaseSchema(statements),
    ),
  );

for (const [clause, reason] of [
  ["CONCURRENTLY", "write it after COMMIT"],
  ["FINALIZE", "apply completes an interrupted DETACH PARTITION \\.\\.\\. CONCURRENTLY itself"],
] as const) {
  native(`the driver refuses DETACH PARTITION … ${clause} in the body`, () =>
    server.withDatabase(async (client) => {
      const detach = `ALTER TABLE ap DETACH PARTITION ap_1 ${clause}`;
      const file = migration(
        "ALTER TABLE ap ATTACH PARTITION ap_2 FOR VALUES FROM (10) TO (20);",
        `${detach};`,
      );
      const url = (await server.cluster()).url(client.database!);
      const error = await Effect.runPromise(
        Effect.flip(applyMigrations(url, [file], await desiredAfter(file), verify)),
      );
      assert.ok(error instanceof PostgresExecutionError, String(error));
      assert.match(
        error.message,
        new RegExp(`statement 6 is not allowed in a migration: .*${reason}: ${detach}`),
      );
      const found = await client.query("SELECT to_regclass('public.ap') AS found");
      assert.equal(found.rows[0].found, null);
    }),
  );
}

native("the other ATTACH and DETACH forms run in a migration", () =>
  server.withDatabase(async (client) => {
    const file = migration(
      "ALTER TABLE ap ATTACH PARTITION ap_2 FOR VALUES FROM (10) TO (20);",
      "ALTER TABLE ap DETACH PARTITION ap_1;",
    );
    const url = (await server.cluster()).url(client.database!);
    await Effect.runPromise(applyMigrations(url, [file], await desiredAfter(file), verify));
    const attached = await client.query(
      "SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid ORDER BY 1",
    );
    assert.deepEqual(
      attached.rows.map((row) => row.relname),
      ["ap_2"],
    );
  }),
);
