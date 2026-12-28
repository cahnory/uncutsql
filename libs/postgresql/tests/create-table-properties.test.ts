// Table properties of CREATE TABLE and CREATE TABLE … AS (ADR 0056 Decisions 2, 3 and 5): parse,
// print, replay into `postgresql:` options, refusals and the model back to SQL. The native tests
// compare the same forms with PostgreSQL's catalog.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { canonicalDatabaseSchema } from "../src/migration/canonical.ts";
import { trivia } from "../src/tokens.ts";
import { parseWithRoles } from "./declared-roles.ts";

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
};

test("CREATE TABLE reads its trailing clauses in PostgreSQL's order and prints them canonically", () => {
  roundTrip("CREATE UNLOGGED TABLE t ()", "CREATE UNLOGGED TABLE t ()");
  roundTrip("CREATE TABLE t () USING heap", "CREATE TABLE t () USING heap");
  roundTrip("CREATE TABLE t () WITH (fillfactor = 70)");
  roundTrip("CREATE TABLE t () WITHOUT OIDS");
  roundTrip("CREATE TABLE t () TABLESPACE pg_default");
  roundTrip(
    "CREATE UNLOGGED TABLE IF NOT EXISTS s.t (\n  a INTEGER\n) USING heap WITH (fillfactor = 70, toast.autovacuum_enabled = false, user_catalog_table) TABLESPACE x",
  );
  roundTrip("CREATE TABLE t () WITH (log_autovacuum_min_duration = -1)");
  roundTrip("CREATE TABLE t () WITH (vacuum_index_cleanup = 'on')");
  roundTrip(
    "CREATE TABLE t () WITH (fillfactor = +70)",
    "CREATE TABLE t () WITH (fillfactor = 70)",
  );
  for (const refused of [
    "CREATE TABLE t () TABLESPACE x USING heap",
    "CREATE TABLE t () WITHOUT OIDS WITH (fillfactor = 70)",
    "CREATE TABLE t () WITH (fillfactor = 70) WITHOUT OIDS",
    "CREATE TABLE t () WITH ()",
    "CREATE UNLOGGED TEMP TABLE t ()",
    "CREATE TABLE t () INHERITS ()",
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(refused)))),
      refused,
    );
  }
});

test("replay records each property as a postgresql: option and drops the defaults", () => {
  assert.deepEqual(
    optionsOf(
      "CREATE UNLOGGED TABLE t (a int) USING heap WITH (autovacuum_enabled) TABLESPACE pg_default",
    ),
    { "postgresql:parameters": ["autovacuum_enabled=true"], "postgresql:unlogged": true },
  );
  assert.deepEqual(optionsOf("CREATE TABLE t (a int) USING heap TABLESPACE pg_default"), {});
  assert.deepEqual(optionsOf("CREATE TABLE t (a int) WITHOUT OIDS"), {});
  assert.deepEqual(optionsOf("CREATE TABLE t (a int) WITH (oids = false)"), {});
  assert.deepEqual(
    optionsOf(
      "CREATE EXTENSION unlisted_ext;\nCREATE TABLE t (a int) USING columnar TABLESPACE fast",
    ),
    {
      "postgresql:accessMethod": "columnar",
      "postgresql:tablespace": "fast",
    },
  );
  assert.deepEqual(
    optionsOf(
      "CREATE TABLE t (a int) WITH (toast.autovacuum_enabled = off, fillfactor = 070, autovacuum_vacuum_scale_factor = 0.10, user_catalog_table = 'TRUE', parallel_workers = 16)",
    ),
    {
      "postgresql:parameters": [
        "autovacuum_vacuum_scale_factor=0.10",
        "fillfactor=70",
        "parallel_workers=16",
        "toast.autovacuum_enabled=off",
        "user_catalog_table=TRUE",
      ],
    },
  );
});

test("CREATE TABLE … AS and SELECT … INTO take the same properties", () => {
  const source = "CREATE TABLE s (a int);\n";
  assert.deepEqual(
    optionsOf(
      `${source}CREATE UNLOGGED TABLE t USING heap WITH (fillfactor = 70) TABLESPACE pg_default AS SELECT a FROM s`,
    ),
    { "postgresql:parameters": ["fillfactor=70"], "postgresql:unlogged": true },
  );
  assert.deepEqual(optionsOf(`${source}SELECT a INTO UNLOGGED t FROM s`), {
    "postgresql:unlogged": true,
  });
  assert.deepEqual(optionsOf(`${source}CREATE TABLE t WITHOUT OIDS AS SELECT a FROM s`), {});
  assert.deepEqual(diagnostics(`${source}CREATE TABLE t WITH (nope) AS SELECT a FROM s`), [
    'IncompatibleChange: CREATE TABLE public.t: unrecognized parameter "nope"',
  ]);
  assert.deepEqual(
    diagnostics(
      `${source}CREATE TABLE t (a int);\nCREATE TABLE IF NOT EXISTS t (a int) WITH (fillfactor = 70)`,
    ),
    [
      "RelationNameCollision: Relation public.t is declared twice in its schema",
      "IgnoredIfNotExists: CREATE TABLE IF NOT EXISTS public.t differs from the existing relation and would be skipped",
    ].slice(1),
  );
});

test("storage parameters are refused as PostgreSQL 18 refuses them", () => {
  const refusal = (parameters: string) => {
    const found = diagnostics(`CREATE TABLE t (a int) WITH (${parameters})`);
    assert.equal(found.length, 1, parameters);
    assert.ok(found[0]!.startsWith("IncompatibleChange: CREATE TABLE public.t: "), found[0]);
    return found[0]!.slice("IncompatibleChange: CREATE TABLE public.t: ".length);
  };
  assert.equal(refusal("nope = 1"), 'unrecognized parameter "nope"');
  assert.equal(refusal("foo.nope = 1"), 'unrecognized parameter namespace "foo"');
  assert.equal(refusal("toast.fillfactor = 70"), 'unrecognized parameter "fillfactor"');
  assert.equal(refusal('"Fillfactor" = 70'), 'unrecognized parameter "Fillfactor"');
  assert.equal(refusal("fillfactor = 5"), 'value 5 out of bounds for option "fillfactor"');
  assert.equal(refusal("fillfactor = -70"), 'value -70 out of bounds for option "fillfactor"');
  assert.equal(
    refusal("fillfactor = 70, fillfactor = 80"),
    'parameter "fillfactor" specified more than once',
  );
  assert.equal(refusal("fillfactor = 'abc'"), 'invalid value for integer option "fillfactor": abc');
  assert.equal(
    refusal("autovacuum_vacuum_threshold = 2147483648"),
    'invalid value for integer option "autovacuum_vacuum_threshold": 2147483648',
  );
  assert.equal(
    refusal("autovacuum_enabled = 'abc'"),
    'invalid value for boolean option "autovacuum_enabled": abc',
  );
  assert.equal(
    refusal("autovacuum_enabled = 1e0"),
    'invalid value for boolean option "autovacuum_enabled": 1e0',
  );
  assert.equal(
    refusal("vacuum_index_cleanup = 'abc'"),
    'invalid value for enum option "vacuum_index_cleanup": abc',
  );
  assert.equal(
    refusal("autovacuum_vacuum_scale_factor = 'abc'"),
    'invalid value for floating point option "autovacuum_vacuum_scale_factor": abc',
  );
  assert.equal(
    refusal("autovacuum_vacuum_scale_factor = 101"),
    'value 101 out of bounds for option "autovacuum_vacuum_scale_factor"',
  );
  assert.equal(refusal("oids = true"), "tables declared WITH OIDS are not supported");
  assert.equal(refusal("oids"), "tables declared WITH OIDS are not supported");
  assert.equal(refusal("oids = 'maybe'"), "oids requires a Boolean value");
  // Accepted, as the engine accepts them.
  for (const accepted of [
    "fillfactor = ' 70 '",
    "fillfactor = 70.0",
    "parallel_workers = 1.5",
    "autovacuum_enabled = t",
    "vacuum_truncate = yes",
    "autovacuum_vacuum_cost_delay = 1e1",
    "toast.vacuum_index_cleanup = auto",
    "toast_tuple_target = 8160",
  ]) {
    assert.ok(optionsOf(`CREATE TABLE t (a int) WITH (${accepted})`), accepted);
  }
});

test("a permanent table may not reference an unlogged one", () => {
  const unlogged = "CREATE UNLOGGED TABLE u (a int PRIMARY KEY);\n";
  const refusal =
    "IncompatibleChange: Table public.t references unlogged table public.u: constraints on permanent tables may reference only permanent tables";
  assert.deepEqual(diagnostics(`${unlogged}CREATE TABLE t (a int REFERENCES u)`), [refusal]);
  assert.deepEqual(diagnostics(`${unlogged}CREATE TABLE t (a int, FOREIGN KEY (a) REFERENCES u)`), [
    refusal,
  ]);
  assert.deepEqual(
    diagnostics(
      `${unlogged}CREATE TABLE t (a int);\nALTER TABLE t ADD FOREIGN KEY (a) REFERENCES u`,
    ),
    [refusal],
  );
  assert.ok(optionsOf(`${unlogged}CREATE UNLOGGED TABLE t (a int REFERENCES u)`));
  assert.ok(
    optionsOf("CREATE TABLE p (a int PRIMARY KEY);\nCREATE UNLOGGED TABLE t (a int REFERENCES p)"),
  );
});

test("the model writes its properties back and the canonical model keeps them", () => {
  const sql =
    "CREATE EXTENSION unlisted_ext;\nCREATE UNLOGGED TABLE public.t (\n  a integer\n) USING columnar WITH (fillfactor = 70, toast.autovacuum_enabled = false, vacuum_index_cleanup = 'ON') TABLESPACE fast;\n";
  const model = Effect.runSync(
    Effect.flatMap(parseWithRoles(sql), (ast) => dialect.toDatabaseSchema(ast)),
  );
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
  );
  assert.ok(written.includes("CREATE UNLOGGED TABLE public.t"), written);
  assert.ok(
    written.includes(
      "USING columnar WITH (fillfactor = 70, toast.autovacuum_enabled = false, vacuum_index_cleanup = 'ON') TABLESPACE fast",
    ),
    written,
  );
  const again = Effect.runSync(
    Effect.flatMap(parseWithRoles(written), (ast) => dialect.toDatabaseSchema(ast)),
  );
  assert.deepEqual(again.tables[0]?.options, model.tables[0]?.options);
  const canonical = Effect.runSync(canonicalDatabaseSchema(model));
  assert.deepEqual(canonical.tables[0]?.options, {
    "postgresql:accessMethod": "columnar",
    "postgresql:parameters": [
      "fillfactor=70",
      "toast.autovacuum_enabled=false",
      "vacuum_index_cleanup=ON",
    ],
    "postgresql:tablespace": "fast",
    "postgresql:unlogged": true,
  });
});

test("a temporary table reads GLOBAL, LOCAL, its trailing clauses and ON COMMIT in order", () => {
  roundTrip("CREATE TEMPORARY TABLE t ()");
  roundTrip("CREATE TEMP TABLE t () ON COMMIT PRESERVE ROWS");
  roundTrip("CREATE TEMP TABLE t () ON COMMIT DELETE ROWS");
  roundTrip("CREATE TEMP TABLE t () ON COMMIT DROP");
  roundTrip(
    "CREATE TEMP TABLE t () USING heap WITH (fillfactor = 70) ON COMMIT DELETE ROWS TABLESPACE pg_default",
  );
  roundTrip("CREATE GLOBAL TEMPORARY TABLE t ()", "CREATE TEMPORARY TABLE t ()");
  roundTrip("CREATE LOCAL TEMP TABLE t ()", "CREATE TEMP TABLE t ()");
  roundTrip("CREATE TABLE t () ON COMMIT DELETE ROWS");
  for (const refused of [
    "CREATE TEMP TABLE t () ON COMMIT DELETE ROWS USING heap",
    "CREATE TEMP TABLE t () TABLESPACE x ON COMMIT DROP",
    "CREATE TEMP TABLE t () ON COMMIT",
    "CREATE TEMP TABLE IF NOT EXISTS t ()",
    "CREATE GLOBAL TABLE t ()",
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(refused)))),
      refused,
    );
  }
});

test("a non-temporary ON COMMIT is refused in replay", () => {
  assert.deepEqual(diagnostics("CREATE TABLE t () ON COMMIT DROP"), [
    "InvalidTemporaryTable: CREATE TABLE public.t: ON COMMIT can only be used on temporary tables",
  ]);
});

test("a temporary table is not part of the structure, and its storage parameters are checked", () => {
  const sql =
    "CREATE TABLE p (a int); CREATE TEMP TABLE t (a int) WITH (fillfactor = 70) ON COMMIT DELETE ROWS";
  assert.deepEqual(optionsOf(sql, "t"), undefined);
  assert.deepEqual(diagnostics("CREATE TEMP TABLE t (a int) WITH (fillfactor = 5)").length, 1);
});
