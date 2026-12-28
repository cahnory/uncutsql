// ALTER TABLE SET LOGGED | UNLOGGED, SET ACCESS METHOD, SET TABLESPACE, SET (…), RESET (…) and SET
// WITHOUT OIDS (ADR 0056 Decisions 2, 3 and 7): parse, print, replay into `postgresql:` options,
// refusals, pass order and costs. The native tests compare the same forms with PostgreSQL.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { CostItem } from "@uncutsql/core";

import { dialect, schema } from "../src/index.ts";
import type { AlterTable } from "../src/index.ts";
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

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0] as AlterTable;
};

test("the table-level actions parse to typed nodes and print canonically", () => {
  assert.deepEqual(roundTrip("alter table t set logged", "ALTER TABLE t SET LOGGED").actions, [
    { _tag: "SetPersistence", persistence: "LOGGED" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET UNLOGGED").actions, [
    { _tag: "SetPersistence", persistence: "UNLOGGED" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET ACCESS METHOD heap").actions, [
    { _tag: "SetAccessMethod", method: "heap" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET ACCESS METHOD DEFAULT").actions, [
    { _tag: "SetAccessMethod" },
  ]);
  assert.deepEqual(roundTrip('ALTER TABLE t SET ACCESS METHOD "Default"').actions, [
    { _tag: "SetAccessMethod", method: "Default" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET TABLESPACE pg_default").actions, [
    { _tag: "SetTablespace", tablespace: "pg_default" },
  ]);
  assert.deepEqual(roundTrip("ALTER TABLE t SET WITHOUT OIDS").actions, [
    { _tag: "SetWithoutOids" },
  ]);
  assert.deepEqual(
    roundTrip(
      "ALTER TABLE t SET (fillfactor = +70, toast.autovacuum_enabled, user_catalog_table = 'on')",
      "ALTER TABLE t SET (fillfactor = 70, toast.autovacuum_enabled, user_catalog_table = 'on')",
    ).actions,
    [
      {
        _tag: "SetParameters",
        parameters: [
          { name: "fillfactor", value: { _tag: "Number", value: "70" } },
          { name: "autovacuum_enabled", namespace: "toast" },
          { name: "user_catalog_table", value: { _tag: "String", value: "on" } },
        ],
      },
    ],
  );
  assert.deepEqual(
    roundTrip("ALTER TABLE t RESET (fillfactor, toast.autovacuum_enabled)").actions,
    [
      {
        _tag: "ResetParameters",
        parameters: [{ name: "fillfactor" }, { name: "autovacuum_enabled", namespace: "toast" }],
      },
    ],
  );
  // A value is parsed; replay refuses it.
  roundTrip("ALTER TABLE t RESET (fillfactor = 70)");
});

test("the table-level actions combine with other actions, in written order", () => {
  const value = roundTrip(
    "ALTER TABLE ONLY s.t SET UNLOGGED, ADD COLUMN c INTEGER, SET (fillfactor = 70), SET TABLESPACE x, SET ACCESS METHOD y, SET WITHOUT OIDS, RESET (fillfactor)",
  );
  assert.deepEqual(
    value.actions.map((action) => action._tag),
    [
      "SetPersistence",
      "AddColumn",
      "SetParameters",
      "SetTablespace",
      "SetAccessMethod",
      "SetWithoutOids",
      "ResetParameters",
    ],
  );
});

test("malformed table-level actions and the unsupported ones are refused", () => {
  for (const sql of [
    "ALTER TABLE t SET",
    "ALTER TABLE t SET ()",
    "ALTER TABLE t RESET ()",
    "ALTER TABLE t RESET fillfactor",
    "ALTER TABLE t SET ACCESS METHOD",
    "ALTER TABLE t SET TABLESPACE",
    "ALTER TABLE t SET WITHOUT",
    "ALTER TABLE t SET LOGGED UNLOGGED",
    "ALTER TABLE t SET SCHEMA",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);
  }
});

test("each action sits in its PostgreSQL pass: SET WITHOUT OIDS drops, the others are miscellaneous", () => {
  const [statement] = Effect.runSync(
    documentCodec.decode(
      "ALTER TABLE t SET LOGGED, SET (fillfactor = 70), DROP COLUMN b, SET WITHOUT OIDS, ADD COLUMN c integer, SET TABLESPACE x",
    ),
  ) as AlterTable[];
  assert.deepEqual(
    applicationOrder(statement!).map(({ action }) => action._tag),
    [
      "DropColumn",
      "SetWithoutOids",
      "AddColumn",
      "SetPersistence",
      "SetParameters",
      "SetTablespace",
    ],
  );
});

const base = "CREATE TABLE t (a integer, b text);\n";
// Table access methods are checked (ADR 0073 Decision 6.3); a name that an unlisted extension may provide is recorded.
const unlisted = "CREATE EXTENSION unlisted_ext;\n";

test("persistence, access method and tablespace set and remove their keys; defaults are absent", () => {
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET UNLOGGED`), { "postgresql:unlogged": true });
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET UNLOGGED, ADD COLUMN c integer`), {
    "postgresql:unlogged": true,
  });
  assert.deepEqual(optionsOf(`CREATE UNLOGGED TABLE t (a integer);\nALTER TABLE t SET LOGGED`), {});
  // The same persistence has no effect.
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET LOGGED`), {});
  assert.deepEqual(optionsOf(`CREATE UNLOGGED TABLE t (a integer);\nALTER TABLE t SET UNLOGGED`), {
    "postgresql:unlogged": true,
  });
  assert.deepEqual(optionsOf(`${unlisted}${base}ALTER TABLE t SET ACCESS METHOD columnar`), {
    "postgresql:accessMethod": "columnar",
  });
  for (const method of ["heap", "DEFAULT"]) {
    assert.deepEqual(
      optionsOf(
        `${unlisted}CREATE TABLE t (a integer) USING columnar;\nALTER TABLE t SET ACCESS METHOD ${method}`,
      ),
      {},
    );
  }
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET TABLESPACE fast`), {
    "postgresql:tablespace": "fast",
  });
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) TABLESPACE fast;\nALTER TABLE t SET TABLESPACE pg_default`,
    ),
    {},
  );
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET WITHOUT OIDS`), {});
});

test("SET (…) merges by name and RESET (…) removes by name, checked as in CREATE TABLE", () => {
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) WITH (fillfactor = 50, autovacuum_enabled = false);\nALTER TABLE t SET (fillfactor = 60, toast.vacuum_truncate = off, vacuum_truncate)`,
    ),
    {
      "postgresql:parameters": [
        "autovacuum_enabled=false",
        "fillfactor=60",
        "toast.vacuum_truncate=off",
        "vacuum_truncate=true",
      ],
    },
  );
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) WITH (fillfactor = 50, toast.autovacuum_enabled = false);\nALTER TABLE t RESET (FILLFACTOR, nope, other.name)`,
    ),
    { "postgresql:parameters": ["toast.autovacuum_enabled=false"] },
  );
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) WITH (fillfactor = 50, toast.autovacuum_enabled = false);\nALTER TABLE t RESET (toast.autovacuum_enabled, fillfactor)`,
    ),
    {},
  );
  // The actions apply in written order.
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) WITH (fillfactor = 50);\nALTER TABLE t SET (fillfactor = 60), RESET (fillfactor)`,
    ),
    {},
  );
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE t (a integer) WITH (fillfactor = 50);\nALTER TABLE t RESET (fillfactor), SET (fillfactor = 60)`,
    ),
    { "postgresql:parameters": ["fillfactor=60"] },
  );
});

test("the parameter refusals carry PostgreSQL's messages and leave the table unchanged", () => {
  const refusals: readonly (readonly [string, string])[] = [
    ["SET (nope = 1)", 'unrecognized parameter "nope"'],
    ["SET (oids = false)", 'unrecognized parameter "oids"'],
    ["SET (foo.x = 1)", 'unrecognized parameter namespace "foo"'],
    ["SET (fillfactor = 5)", 'value 5 out of bounds for option "fillfactor"'],
    ["SET (fillfactor)", 'invalid value for integer option "fillfactor": true'],
    ["SET (fillfactor = 50, fillfactor = 60)", 'parameter "fillfactor" specified more than once'],
    ["RESET (fillfactor = 1)", "RESET must not include values for parameters"],
    ["RESET (nope = 1)", "RESET must not include values for parameters"],
  ];
  for (const [action, message] of refusals) {
    assert.deepEqual(
      diagnostics(`${base}ALTER TABLE t ADD COLUMN c integer, ${action}`),
      [
        `IncompatibleChange: ALTER TABLE public.t ${action.startsWith("SET") ? "SET (…)" : "RESET (…)"}: ${message}`,
      ],
      action,
    );
  }
});

test("persistence changes refuse as PostgreSQL does, a self-reference excepted", () => {
  const references =
    "CREATE TABLE p (a integer PRIMARY KEY);\nCREATE TABLE t (a integer REFERENCES p);\n";
  assert.deepEqual(diagnostics(`${references}ALTER TABLE p SET UNLOGGED`), [
    'IncompatibleChange: ALTER TABLE public.p SET UNLOGGED: could not change table "p" to unlogged because it references logged table "t"',
  ]);
  const unlogged =
    "CREATE UNLOGGED TABLE u (a integer PRIMARY KEY);\nCREATE UNLOGGED TABLE t (a integer REFERENCES u);\n";
  assert.deepEqual(diagnostics(`${unlogged}ALTER TABLE t SET LOGGED`), [
    'IncompatibleChange: ALTER TABLE public.t SET LOGGED: could not change table "t" to logged because it references unlogged table "u"',
  ]);
  // The references that stay valid, and a self-reference.
  assert.deepEqual(optionsOf(`${unlogged}ALTER TABLE u SET LOGGED`, "u"), {});
  assert.deepEqual(optionsOf(`${references}ALTER TABLE t SET UNLOGGED`), {
    "postgresql:unlogged": true,
  });
  assert.deepEqual(
    optionsOf(
      `CREATE TABLE s (a integer PRIMARY KEY, b integer REFERENCES s);\nALTER TABLE s SET UNLOGGED`,
      "s",
    ),
    { "postgresql:unlogged": true },
  );
  // The same persistence has no effect, so the references are not checked.
  assert.deepEqual(optionsOf(`${unlogged}ALTER TABLE t SET UNLOGGED`), {
    "postgresql:unlogged": true,
  });
});

test("several tablespace, access method or persistence changes refuse as PostgreSQL does", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      base,
      "SET TABLESPACE a, SET TABLESPACE a",
      "ALTER TABLE public.t SET TABLESPACE a: cannot have multiple SET TABLESPACE subcommands",
    ],
    [
      `${unlisted}${base}`,
      "SET ACCESS METHOD x, SET ACCESS METHOD heap",
      "ALTER TABLE public.t SET ACCESS METHOD heap: cannot have multiple SET ACCESS METHOD subcommands",
    ],
    [
      base,
      "SET UNLOGGED, SET LOGGED",
      "ALTER TABLE public.t SET LOGGED: cannot change persistence setting twice",
    ],
    [
      "CREATE UNLOGGED TABLE t (a integer);\n",
      "SET LOGGED, SET LOGGED",
      "ALTER TABLE public.t SET LOGGED: cannot change persistence setting twice",
    ],
  ];
  for (const [setup, actions, message] of cases) {
    assert.deepEqual(
      diagnostics(`${setup}ALTER TABLE t ${actions}`),
      [`IncompatibleChange: ${message}`],
      actions,
    );
  }
  // Only a change that changes something counts: a no-op first action leaves the second free.
  assert.deepEqual(optionsOf(`${base}ALTER TABLE t SET LOGGED, SET UNLOGGED`), {
    "postgresql:unlogged": true,
  });
  assert.deepEqual(
    optionsOf(`${unlisted}${base}ALTER TABLE t SET ACCESS METHOD heap, SET ACCESS METHOD x`),
    {
      "postgresql:accessMethod": "x",
    },
  );
  assert.deepEqual(
    optionsOf(`${base}ALTER TABLE t SET ACCESS METHOD heap, SET ACCESS METHOD heap`),
    {},
  );
});

test("a refusal of the statement applies none of its actions, and a temporary table stays unsupported", () => {
  assert.deepEqual(
    diagnostics(
      `${base}ALTER TABLE t SET UNLOGGED, SET (nope = 1); ALTER TABLE t ADD COLUMN c integer`,
    ),
    ['IncompatibleChange: ALTER TABLE public.t SET (…): unrecognized parameter "nope"'],
  );
  assert.deepEqual(
    diagnostics("CREATE TEMPORARY TABLE tmp (a integer);\nALTER TABLE tmp SET LOGGED"),
    ["UnsupportedTemporaryTable: ALTER TABLE on temporary table pg_temp.tmp is not supported yet"],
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

test("the table-level actions lock ACCESS EXCLUSIVE and rewrite only when they change something", () => {
  const exclusive = "lock ACCESS EXCLUSIVE t";
  const rewritten = [exclusive, "rewrite t"];
  assert.deepEqual(
    costsOf(
      "CREATE EXTENSION unlisted_ext;\nCREATE TABLE t (a integer)",
      `ALTER TABLE t SET UNLOGGED;
       ALTER TABLE t SET UNLOGGED;
       ALTER TABLE t SET LOGGED;
       ALTER TABLE t SET ACCESS METHOD heap;
       ALTER TABLE t SET ACCESS METHOD x;
       ALTER TABLE t SET ACCESS METHOD x;
       ALTER TABLE t SET TABLESPACE pg_default;
       ALTER TABLE t SET TABLESPACE fast;
       ALTER TABLE t SET TABLESPACE fast;
       ALTER TABLE t SET WITHOUT OIDS`,
    ),
    [
      rewritten,
      [exclusive],
      rewritten,
      [exclusive],
      rewritten,
      [exclusive],
      [exclusive],
      rewritten,
      [exclusive],
      [exclusive],
    ],
  );
  // Several actions of one statement rewrite the table once.
  assert.deepEqual(
    costsOf(
      "CREATE EXTENSION unlisted_ext;\nCREATE TABLE t (a integer)",
      "ALTER TABLE t SET UNLOGGED, SET TABLESPACE fast, SET ACCESS METHOD x",
    ),
    [rewritten],
  );
});

test("SET (…) and RESET (…) lock ACCESS EXCLUSIVE only for the parameters that need it, and never rewrite", () => {
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a integer)",
      `ALTER TABLE t SET (fillfactor = 70, autovacuum_enabled = false, toast.vacuum_truncate = off);
       ALTER TABLE t SET (user_catalog_table = true);
       ALTER TABLE t SET (fillfactor = 70, user_catalog_table);
       ALTER TABLE t RESET (fillfactor);
       ALTER TABLE t RESET (user_catalog_table)`,
    ),
    [[], ["lock ACCESS EXCLUSIVE t"], ["lock ACCESS EXCLUSIVE t"], [], ["lock ACCESS EXCLUSIVE t"]],
  );
});

test("the table-level actions have no row flows", () => {
  const flows = Effect.runSync(
    Effect.flatMap(
      parseWithRoles(`${base}ALTER TABLE t SET UNLOGGED, SET (fillfactor = 70), SET TABLESPACE x`),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  assert.deepEqual(
    flows.map((flow) => flow._tag),
    ["StructureFlow", "StructureFlow", "StructureFlow"],
  );
  const alter = flows[2];
  assert.ok(alter?._tag === "StructureFlow");
  assert.deepEqual(alter.steps, []);
});

test("ROW LEVEL SECURITY actions parse, print canonically and replay as independent properties", () => {
  assert.deepEqual(
    roundTrip(
      "alter table t enable row level security, force row level security, no force row level security, disable row level security",
      "ALTER TABLE t ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY",
    ).actions.map(
      (action) => action._tag === "SetRowSecurity" || action._tag === "SetForceRowSecurity",
    ),
    [true, true, true, true],
  );
  const base = "CREATE TABLE t (a integer);";
  assert.deepEqual(optionsOf(`${base} ALTER TABLE t ENABLE ROW LEVEL SECURITY`), {
    "postgresql:rowSecurity": true,
  });
  assert.deepEqual(optionsOf(`${base} ALTER TABLE t FORCE ROW LEVEL SECURITY`), {
    "postgresql:forceRowSecurity": true,
  });
  assert.deepEqual(
    optionsOf(
      `${base} ALTER TABLE t ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY`,
    ),
    { "postgresql:forceRowSecurity": true },
  );
  assert.deepEqual(
    optionsOf(`${base} ALTER TABLE t FORCE ROW LEVEL SECURITY, NO FORCE ROW LEVEL SECURITY`),
    {},
  );
});

test("the row security actions lock ACCESS EXCLUSIVE, rewrite nothing and have no row flows", () => {
  assert.deepEqual(
    costsOf(
      "CREATE TABLE t (a integer)",
      "ALTER TABLE t ENABLE ROW LEVEL SECURITY; ALTER TABLE t NO FORCE ROW LEVEL SECURITY",
    ),
    [["lock ACCESS EXCLUSIVE t"], ["lock ACCESS EXCLUSIVE t"]],
  );
});

test("ENABLE and DISABLE RULE parse to typed actions and print canonically", () => {
  assert.deepEqual(
    roundTrip(
      "alter table t enable rule r1, enable replica rule r2, enable always rule r3, disable rule r4",
      "ALTER TABLE t ENABLE RULE r1, ENABLE REPLICA RULE r2, ENABLE ALWAYS RULE r3, DISABLE RULE r4",
    ).actions,
    [
      { _tag: "SetRule", mode: "ENABLE", name: "r1" },
      { _tag: "SetRule", mode: "REPLICA", name: "r2" },
      { _tag: "SetRule", mode: "ALWAYS", name: "r3" },
      { _tag: "SetRule", mode: "DISABLE", name: "r4" },
    ],
  );
});

test("replay refuses a whole ALTER TABLE that names a missing rule", () => {
  const found = diagnostics(
    "CREATE TABLE t (a integer); ALTER TABLE t ENABLE ROW LEVEL SECURITY, ENABLE RULE r",
  );
  assert.equal(found.length, 1);
  assert.match(found[0]!, /^UndeclaredRule: .*rule "r" for relation "t" does not exist/);
});
