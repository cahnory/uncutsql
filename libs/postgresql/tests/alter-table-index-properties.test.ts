// ALTER TABLE OWNER TO, CLUSTER ON, SET WITHOUT CLUSTER, REPLICA IDENTITY and ALTER TABLE ALL IN
// TABLESPACE (ADR 0056 Decisions 2.8 and 3.1): parse, print, replay into `postgresql:` options,
// refusals, effects of other statements on the properties that name an index, pass order, costs
// and the model written back. The native tests compare the same forms with PostgreSQL.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import type { AlterTable, AlterTableMoveAll } from "../src/index.ts";
import { canonicalDatabaseSchema } from "../src/migration/canonical.ts";
import { applicationOrder } from "../src/model/alter-order.ts";
import { trivia } from "../src/tokens.ts";
import { declarationCount, parseWithRoles } from "./declared-roles.ts";

const documentCodec = document(schema, trivia);

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const optionsOf = (sql: string, table = "t") => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success.tables.find((item) => item.name === table)?.options;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const decoded = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const roundTrip = (sql: string, expected = sql) => decoded(sql, expected) as AlterTable;
const moveAll = (sql: string, expected = sql) => decoded(sql, expected) as AlterTableMoveAll;

test("OWNER TO, CLUSTER ON, SET WITHOUT CLUSTER and REPLICA IDENTITY parse to typed nodes", () => {
  assert.deepEqual(roundTrip("alter table t owner to Bob", "ALTER TABLE t OWNER TO bob").actions, [
    { _tag: "OwnerTo", role: "bob" },
  ]);
  assert.deepEqual(roundTrip('ALTER TABLE t OWNER TO "Bob"').actions, [
    { _tag: "OwnerTo", role: "Bob" },
  ]);
  for (const word of ["CURRENT_USER", "CURRENT_ROLE", "SESSION_USER"]) {
    assert.deepEqual(roundTrip(`ALTER TABLE t OWNER TO ${word}`).actions, [
      { _tag: "OwnerTo", role: word },
    ]);
  }
  assert.deepEqual(roundTrip("ALTER TABLE t CLUSTER ON i").actions, [
    { _tag: "ClusterOn", index: "i" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET WITHOUT CLUSTER").actions, [
    { _tag: "SetWithoutCluster" },
  ]);
  for (const identity of ["DEFAULT", "FULL", "NOTHING"]) {
    assert.deepEqual(roundTrip(`ALTER TABLE t REPLICA IDENTITY ${identity}`).actions, [
      { _tag: "ReplicaIdentity", identity },
    ]);
  }
  assert.deepEqual(roundTrip("ALTER TABLE t REPLICA IDENTITY USING INDEX i").actions, [
    { _tag: "ReplicaIdentity", identity: { index: "i" } },
  ]);
  // They combine with other actions, in written order.
  assert.deepEqual(
    roundTrip(
      "ALTER TABLE ONLY s.t OWNER TO bob, ADD COLUMN c INTEGER, CLUSTER ON i, REPLICA IDENTITY FULL, SET WITHOUT CLUSTER",
    ).actions.map((action) => action._tag),
    ["OwnerTo", "AddColumn", "ClusterOn", "ReplicaIdentity", "SetWithoutCluster"],
  );
});

test("ALTER TABLE ALL IN TABLESPACE parses to AlterTableMoveAll", () => {
  assert.deepEqual(
    moveAll(
      'alter table all in tablespace Fast owned by current_user, Bob, "Al" set tablespace slow nowait',
      'ALTER TABLE ALL IN TABLESPACE fast OWNED BY CURRENT_USER, bob, "Al" SET TABLESPACE slow NOWAIT',
    ),
    {
      _tag: "AlterTableMoveAll",
      nowait: true,
      owners: ["CURRENT_USER", "bob", "Al"],
      tablespace: "fast",
      target: "slow",
    },
  );
  assert.deepEqual(moveAll("ALTER TABLE ALL IN TABLESPACE a SET TABLESPACE b"), {
    _tag: "AlterTableMoveAll",
    tablespace: "a",
    target: "b",
  });
});

test("malformed forms are refused", () => {
  for (const sql of [
    "ALTER TABLE t OWNER TO",
    "ALTER TABLE t OWNER bob",
    "ALTER TABLE t CLUSTER ON",
    "ALTER TABLE t CLUSTER i",
    "ALTER TABLE t SET WITHOUT CLUSTER x",
    "ALTER TABLE t REPLICA IDENTITY",
    "ALTER TABLE t REPLICA IDENTITY USING INDEX",
    "ALTER TABLE t REPLICA IDENTITY USING i",
    "ALTER TABLE ALL IN TABLESPACE a",
    "ALTER TABLE ALL IN TABLESPACE a OWNED BY SET TABLESPACE b",
    "ALTER TABLE ALL IN TABLESPACE a OWNED BY x",
    "ALTER TABLE ALL IN TABLESPACE a SET TABLESPACE b c",
    "ALTER TABLE ALL IN TABLESPACE a SET TABLESPACE b, OWNER TO x",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);
  }
});

test("the new actions sit in the miscellaneous pass", () => {
  const [list] = Effect.runSync(
    documentCodec.decode(
      "ALTER TABLE t OWNER TO bob, CLUSTER ON i, DROP COLUMN b, REPLICA IDENTITY FULL, SET WITHOUT CLUSTER, ADD COLUMN c integer",
    ),
  ) as AlterTable[];
  assert.deepEqual(
    applicationOrder(list!).map(({ action }) => action._tag),
    ["DropColumn", "AddColumn", "OwnerTo", "ClusterOn", "ReplicaIdentity", "SetWithoutCluster"],
  );
});

const base = "CREATE TABLE t (a integer NOT NULL, b text);\nCREATE UNIQUE INDEX i ON t (a);\n";

test("OWNER TO records a named role, folded unless quoted; the three words leave no owner", () => {
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t OWNER TO Bob`), { "postgresql:owner": "bob" });
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t OWNER TO "Bob"`), {
    "postgresql:owner": "Bob",
  });
  for (const word of ["CURRENT_USER", "CURRENT_ROLE", "SESSION_USER"]) {
    assert.deepEqual(optionsOf(`${base}ALTER TABLE t OWNER TO ${word}`), {}, word);
    assert.deepEqual(optionsOf(`${base}ALTER TABLE t OWNER TO bob, OWNER TO ${word}`), {}, word);
  }
});

test("CLUSTER ON and SET WITHOUT CLUSTER set and remove the clustering index", () => {
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t CLUSTER ON i`), { "postgresql:clusterOn": "i" });
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t CLUSTER ON i, SET WITHOUT CLUSTER`), {});
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET WITHOUT CLUSTER`), {});
  // The index of a constraint, and gist.
  assert.deepEqual(
    optionsOf(`CREATE TABLE t (a integer PRIMARY KEY);\nALTER TABLE t CLUSTER ON t_pkey`),
    { "postgresql:clusterOn": "t_pkey" },
  );
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer, b text UNIQUE);\nALTER TABLE t CLUSTER ON t_b_key, CLUSTER ON t_b_key`,
    ),
    { "postgresql:clusterOn": "t_b_key" },
  );
  assert.deepEqual(
    optionsOf(
      `CREATE EXTENSION btree_gist;\nCREATE TABLE t (a integer);\nCREATE INDEX g ON t USING gist (a);\nALTER TABLE t CLUSTER ON g`,
    ),
    { "postgresql:clusterOn": "g" },
  );
  // Another index replaces it.
  assert.deepEqual(
    optionsOf(`${base}CREATE INDEX j ON t (b);\nALTER TABLE t CLUSTER ON i, CLUSTER ON j`),
    { "postgresql:clusterOn": "j" },
  );
});

test("REPLICA IDENTITY sets full, nothing or an index; DEFAULT is absent", () => {
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY FULL`), {
    "postgresql:replicaIdentity": "full",
  });
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY NOTHING`), {
    "postgresql:replicaIdentity": "nothing",
  });
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY USING INDEX i`), {
    "postgresql:replicaIdentity": { index: "i" },
  });
  assert.deepEqual(
    optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY FULL, REPLICA IDENTITY DEFAULT`),
    {},
  );
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY DEFAULT`), {});
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer PRIMARY KEY);\nALTER TABLE t REPLICA IDENTITY USING INDEX t_pkey`,
    ),
    { "postgresql:replicaIdentity": { index: "t_pkey" } },
  );
});

test("the index refusals carry PostgreSQL's messages and leave the table unchanged", () => {
  const setup = `${base}CREATE TABLE u (a integer NOT NULL);
CREATE UNIQUE INDEX other ON u (a);
CREATE INDEX plain ON t (a);
CREATE UNIQUE INDEX partial ON t (a) WHERE a > 0;
CREATE UNIQUE INDEX expr ON t ((a + 1));
CREATE UNIQUE INDEX nullable ON t (b);
CREATE INDEX hashed ON t USING hash (a);
CREATE TABLE d (a integer NOT NULL, UNIQUE (a) DEFERRABLE);\n`;
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "t",
      "CLUSTER ON nope",
      'UndeclaredIndex: ALTER TABLE public.t CLUSTER ON nope: index "nope" for table "t" does not exist',
    ],
    [
      "t",
      "CLUSTER ON other",
      'IncompatibleChange: ALTER TABLE public.t CLUSTER ON other: "other" is not an index for table "t"',
    ],
    [
      "t",
      "CLUSTER ON u",
      'IncompatibleChange: ALTER TABLE public.t CLUSTER ON u: "u" is not an index',
    ],
    [
      "t",
      "CLUSTER ON partial",
      'IncompatibleChange: ALTER TABLE public.t CLUSTER ON partial: cannot cluster on partial index "partial"',
    ],
    [
      "t",
      "CLUSTER ON hashed",
      'IncompatibleChange: ALTER TABLE public.t CLUSTER ON hashed: cannot cluster on index "hashed" because access method does not support clustering',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX nope",
      'UndeclaredIndex: ALTER TABLE public.t REPLICA IDENTITY USING INDEX nope: index "nope" for table "t" does not exist',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX other",
      'IncompatibleChange: ALTER TABLE public.t REPLICA IDENTITY USING INDEX other: "other" is not an index for table "t"',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX plain",
      'IncompatibleChange: ALTER TABLE public.t REPLICA IDENTITY USING INDEX plain: cannot use non-unique index "plain" as replica identity',
    ],
    [
      "d",
      "REPLICA IDENTITY USING INDEX d_a_key",
      'IncompatibleChange: ALTER TABLE public.d REPLICA IDENTITY USING INDEX d_a_key: cannot use non-immediate index "d_a_key" as replica identity',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX expr",
      'IncompatibleChange: ALTER TABLE public.t REPLICA IDENTITY USING INDEX expr: cannot use expression index "expr" as replica identity',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX partial",
      'IncompatibleChange: ALTER TABLE public.t REPLICA IDENTITY USING INDEX partial: cannot use partial index "partial" as replica identity',
    ],
    [
      "t",
      "REPLICA IDENTITY USING INDEX nullable",
      'IncompatibleChange: ALTER TABLE public.t REPLICA IDENTITY USING INDEX nullable: index "nullable" cannot be used as replica identity because column "b" is nullable',
    ],
  ];
  for (const [table, action, message] of cases) {
    assert.deepEqual(
      diagnostics(`${setup}ALTER TABLE ${table} OWNER TO bob, ${action}`),
      [message],
      action,
    );
  }
});

test("the properties follow the rename of the index's constraint and survive a column rebuild", () => {
  const keyed =
    "CREATE TABLE t (a integer PRIMARY KEY, b text);\nALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey;\n";
  assert.deepEqual(optionsOf(`${keyed}ALTER TABLE t RENAME CONSTRAINT t_pkey TO k`), {
    "postgresql:clusterOn": "k",
    "postgresql:replicaIdentity": { index: "k" },
  });
  assert.deepEqual(optionsOf(`${keyed}ALTER TABLE t ALTER COLUMN a TYPE bigint`), {
    "postgresql:clusterOn": "t_pkey",
    "postgresql:replicaIdentity": { index: "t_pkey" },
  });
  const plain = `${base}ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i;\n`;
  assert.deepEqual(optionsOf(`${plain}ALTER TABLE t ALTER COLUMN a TYPE bigint`), {
    "postgresql:clusterOn": "i",
    "postgresql:replicaIdentity": { index: "i" },
  });
  // A table or column rename keeps the index name.
  assert.deepEqual(optionsOf(`${keyed}ALTER TABLE t RENAME COLUMN a TO c`), {
    "postgresql:clusterOn": "t_pkey",
    "postgresql:replicaIdentity": { index: "t_pkey" },
  });
});

test("dropping the index removes the clustering and turns the replica identity into nothing", () => {
  const plain = `${base}ALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX i;\n`;
  const gone = { "postgresql:replicaIdentity": "nothing" };
  assert.deepEqual(optionsOf(`${plain}DROP INDEX i`), gone);
  assert.deepEqual(optionsOf(`${plain}ALTER TABLE t DROP COLUMN a`), gone);
  assert.deepEqual(optionsOf(`${plain}ALTER TABLE t DROP COLUMN a CASCADE`), gone);
  const keyed =
    "CREATE TABLE t (a integer PRIMARY KEY, b text);\nALTER TABLE t CLUSTER ON t_pkey, REPLICA IDENTITY USING INDEX t_pkey;\n";
  assert.deepEqual(optionsOf(`${keyed}ALTER TABLE t DROP CONSTRAINT t_pkey`), gone);
  assert.deepEqual(optionsOf(`${keyed}ALTER TABLE t DROP COLUMN a`), gone);
  // Another index, or only one of the two properties, stays.
  assert.deepEqual(optionsOf(`${plain}CREATE INDEX j ON t (b);\nDROP INDEX j`), {
    "postgresql:clusterOn": "i",
    "postgresql:replicaIdentity": { index: "i" },
  });
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer NOT NULL, b text NOT NULL);\nCREATE UNIQUE INDEX i ON t (a);\nCREATE UNIQUE INDEX j ON t (a, b);\nALTER TABLE t CLUSTER ON i, REPLICA IDENTITY USING INDEX j;\nDROP INDEX i`,
    ),
    { "postgresql:replicaIdentity": { index: "j" } },
  );
  // FULL and NOTHING do not name an index.
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t REPLICA IDENTITY FULL;\nDROP INDEX i`), {
    "postgresql:replicaIdentity": "full",
  });
});

test("DROP NOT NULL of a column of the replica identity index is refused", () => {
  const unique =
    "CREATE TABLE t (a integer NOT NULL, b integer NOT NULL, c text);\nCREATE UNIQUE INDEX i ON t (a, b);\n";
  assert.deepEqual(
    diagnostics(
      `${unique}ALTER TABLE t REPLICA IDENTITY USING INDEX i;\nALTER TABLE t ALTER COLUMN b DROP NOT NULL`,
    ),
    [
      'IncompatibleChange: ALTER TABLE public.t ALTER COLUMN b DROP NOT NULL: column "b" is in index used as replica identity',
    ],
  );
  // Another column, or another identity, is free.
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer NOT NULL, b integer NOT NULL);\nCREATE UNIQUE INDEX i ON t (a);\nALTER TABLE t REPLICA IDENTITY USING INDEX i;\nALTER TABLE t ALTER COLUMN b DROP NOT NULL`,
    ),
    { "postgresql:replicaIdentity": { index: "i" } },
  );
  assert.deepEqual(
    optionsOf(
      `${unique}ALTER TABLE t REPLICA IDENTITY FULL;\nALTER TABLE t ALTER COLUMN b DROP NOT NULL`,
    ),
    { "postgresql:replicaIdentity": "full" },
  );
});

test("ALL IN TABLESPACE moves the tables of the tablespace, with the owner filter", () => {
  const tables = `CREATE TABLE a (x integer);
CREATE TABLE b (x integer) TABLESPACE fast;
CREATE TABLE c (x integer) TABLESPACE fast;
ALTER TABLE c OWNER TO bob;
CREATE TABLE d (x integer) TABLESPACE other;\n`;
  const options = (sql: string) =>
    Object.fromEntries(
      ["a", "b", "c", "d"].map((name) => [name, optionsOf(`${tables}${sql}`, name)]),
    );
  assert.deepEqual(options("ALTER TABLE ALL IN TABLESPACE fast SET TABLESPACE slow"), {
    a: {},
    b: { "postgresql:tablespace": "slow" },
    c: { "postgresql:owner": "bob", "postgresql:tablespace": "slow" },
    d: { "postgresql:tablespace": "other" },
  });
  assert.deepEqual(
    options("ALTER TABLE ALL IN TABLESPACE fast OWNED BY bob SET TABLESPACE slow NOWAIT"),
    {
      a: {},
      b: { "postgresql:tablespace": "fast" },
      c: { "postgresql:owner": "bob", "postgresql:tablespace": "slow" },
      d: { "postgresql:tablespace": "other" },
    },
  );
  // The default tablespace matches the tables that have none, and a move to it clears the key.
  assert.deepEqual(options("ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE slow"), {
    a: { "postgresql:tablespace": "slow" },
    b: { "postgresql:tablespace": "fast" },
    c: { "postgresql:owner": "bob", "postgresql:tablespace": "fast" },
    d: { "postgresql:tablespace": "other" },
  });
  assert.deepEqual(options("ALTER TABLE ALL IN TABLESPACE fast SET TABLESPACE pg_default"), {
    a: {},
    b: {},
    c: { "postgresql:owner": "bob" },
    d: { "postgresql:tablespace": "other" },
  });
  // A move to the same tablespace, and a tablespace without tables, change nothing.
  assert.deepEqual(options("ALTER TABLE ALL IN TABLESPACE fast SET TABLESPACE fast"), options(""));
  assert.deepEqual(
    options("ALTER TABLE ALL IN TABLESPACE nowhere SET TABLESPACE slow"),
    options(""),
  );
});

test("OWNED BY CURRENT_USER matches the tables with no owner, a named role the recorded one", () => {
  const tables = `CREATE TABLE a (x integer);
CREATE TABLE b (x integer);
ALTER TABLE b OWNER TO Bob;
CREATE TABLE c (x integer);
ALTER TABLE c OWNER TO CURRENT_USER;\n`;
  const moved = (owned: string) =>
    ["a", "b", "c"].filter(
      (name) =>
        optionsOf(
          `${tables}ALTER TABLE ALL IN TABLESPACE pg_default OWNED BY ${owned} SET TABLESPACE x`,
          name,
        )?.["postgresql:tablespace"] === "x",
    );
  assert.deepEqual(moved("CURRENT_USER"), ["a", "c"]);
  assert.deepEqual(moved("SESSION_USER"), ["a", "c"]);
  assert.deepEqual(moved("CURRENT_ROLE, bob"), ["a", "b", "c"]);
  assert.deepEqual(moved("bob"), ["b"]);
  assert.deepEqual(moved('"Bob"'), []);
  assert.deepEqual(moved("nobody"), []);
  // The tables with no owner and no tablespace move with the one statement of the task.
  assert.deepEqual(
    optionsOf(
      "CREATE TABLE t (x integer);\nALTER TABLE ALL IN TABLESPACE pg_default OWNED BY CURRENT_USER SET TABLESPACE x",
    ),
    { "postgresql:tablespace": "x" },
  );
});

test("ALL IN TABLESPACE leaves external and temporary tables alone", () => {
  assert.deepEqual(
    optionsOf(
      `CREATE TEMPORARY TABLE tmp (a integer);\nCREATE TABLE t (a integer);\nALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE x`,
    ),
    { "postgresql:tablespace": "x" },
  );
});

const costsOf = (before: string, sql: string): readonly (readonly string[])[] => {
  const flows = Effect.runSync(
    Effect.flatMap(parseWithRoles(`${before};\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  );
  const skip =
    Effect.runSync(dialect.parse(before)).length + declarationCount(`${before};\n${sql}`);
  const label = (item: CostItem) => {
    const on = "table" in item && item.table ? item.table.name : "";
    return item._tag === "Lock" ? `lock ${item.mode} ${on}` : `${item._tag.toLowerCase()} ${on}`;
  };
  return flows.slice(skip).map((flow) => (flow.costs ?? []).map(label));
};

test("OWNER TO and REPLICA IDENTITY lock ACCESS EXCLUSIVE; CLUSTER ON and SET WITHOUT CLUSTER report no lock", () => {
  const exclusive = ["lock ACCESS EXCLUSIVE t"];
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a integer NOT NULL);\nCREATE UNIQUE INDEX i ON t (a)",
      `ALTER TABLE t OWNER TO bob;
       ALTER TABLE t REPLICA IDENTITY FULL;
       ALTER TABLE t REPLICA IDENTITY USING INDEX i;
       ALTER TABLE t CLUSTER ON i;
       ALTER TABLE t SET WITHOUT CLUSTER;
       ALTER TABLE t CLUSTER ON i, OWNER TO bob`,
    ),
    [exclusive, exclusive, exclusive, [], [], exclusive],
  );
});

test("ALL IN TABLESPACE locks ACCESS EXCLUSIVE and rewrites each moved table", () => {
  const rewritten = (name: string) => [`lock ACCESS EXCLUSIVE ${name}`, `rewrite ${name}`];
  assert.deepEqual(
    costsOf(
      "CREATE TABLE a (x integer);\nCREATE TABLE b (x integer) TABLESPACE fast;\nCREATE TABLE c (x integer) TABLESPACE fast",
      `ALTER TABLE ALL IN TABLESPACE fast SET TABLESPACE slow;
       ALTER TABLE ALL IN TABLESPACE fast SET TABLESPACE slow;
       ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE slow`,
    ),
    [
      ["lock ACCESS EXCLUSIVE b", "lock ACCESS EXCLUSIVE c", "rewrite b", "rewrite c"],
      [],
      rewritten("a"),
    ],
  );
});

test("the new actions and ALL IN TABLESPACE have no row flows", () => {
  const flows = Effect.runSync(
    Effect.flatMap(
      parseWithRoles(
        `${base}ALTER TABLE t OWNER TO bob, CLUSTER ON i, REPLICA IDENTITY FULL;\nALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE x`,
      ),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  for (const flow of flows.slice(3)) {
    assert.ok(flow._tag === "StructureFlow");
    assert.deepEqual(flow.steps, []);
  }
});

test("the model writes the properties after the indexes and replays to the same model", () => {
  const sql = `${base}ALTER TABLE t OWNER TO bob, CLUSTER ON i, REPLICA IDENTITY USING INDEX i`;
  const parsed = Effect.runSync(parseWithRoles(sql));
  const model = Effect.runSync(dialect.toDatabaseSchema(parsed));
  const text = Effect.runSync(Effect.flatMap(fromDatabaseSchema(model), documentCodec.encode));
  assert.ok(
    text.indexOf("CREATE UNIQUE INDEX i") <
      text.indexOf("OWNER TO bob, CLUSTER ON i, REPLICA IDENTITY USING INDEX i"),
    text,
  );
  assert.deepEqual(
    Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(parseWithRoles(text)))),
    model,
  );
  for (const [options, expected] of [
    [{ "postgresql:replicaIdentity": "full" }, "REPLICA IDENTITY FULL"],
    [{ "postgresql:replicaIdentity": "nothing" }, "REPLICA IDENTITY NOTHING"],
    [{ "postgresql:owner": "Bob" }, 'OWNER TO "Bob"'],
  ] as const) {
    const changed = {
      ...model,
      externals: { roles: [{ name: "bob" }, { name: "Bob" }] },
      tables: model.tables.map((table) => ({ ...table, options })),
    };
    const out = Effect.runSync(Effect.flatMap(fromDatabaseSchema(changed), documentCodec.encode));
    assert.ok(out.includes(expected), out);
  }
});

test("the canonical model keeps the property keys", () => {
  const sql = `${base}ALTER TABLE t OWNER TO bob, CLUSTER ON i, REPLICA IDENTITY USING INDEX i`;
  const model = Effect.runSync(dialect.toDatabaseSchema(Effect.runSync(parseWithRoles(sql))));
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(canonical.tables.find((item) => item.name === "t")?.options, {
    "postgresql:clusterOn": "i",
    "postgresql:owner": "bob",
    "postgresql:replicaIdentity": { index: "i" },
  });
});
