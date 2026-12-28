import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  classifyFlows,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DataFlow, MigrationDecision, StatementFlow, StructureStep } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));
const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));

const answers = {
  column: { action: "accept_loss" },
  table: { action: "accept_loss" },
  type_change_failure: { action: "accept_failure" },
  type_change_loss: { action: "guard" },
};

/** The flows of what `generate` writes from `before` to `after`, over `before`, with classes. */
const generated = (before: string, after: string, answer: Record<string, object> = {}) => {
  const pending = Effect.runSync(
    prepareMigrationDecisions(model(before), model(after), dialect.typeChange),
  );
  const decisions = pending.decisions.map((decision) => {
    const kind =
      "kind" in decision ? decision.kind! : "column" in decision ? "column" : ("table" as const);
    return {
      ...decision,
      resolution: answer[kind] ?? answers[kind as keyof typeof answers],
    };
  }) as MigrationDecision[];
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
  const prefix = Effect.runSync(dialect.parse(before)).length;
  const own = flows(`${before};\n${sql}`).slice(prefix);
  const classes = classifyFlows({
    after: pending.after,
    before: pending.before,
    decisions,
    flows: own,
    typeChange: dialect.typeChange,
  });
  return { classes, flows: own, sql };
};

const data = (items: readonly StatementFlow[]) =>
  items.filter((flow): flow is DataFlow => flow._tag === "DataFlow");
const steps = (items: readonly StatementFlow[]): readonly StructureStep[] =>
  items.flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []));
const guards = (items: readonly StatementFlow[]) =>
  data(items).flatMap((flow) => (flow.guard ? [flow.guard] : []));
const converted = (items: readonly StatementFlow[]) => {
  const step = steps(items).find((item) => item._tag === "ColumnConverted");
  assert.ok(step?._tag === "ColumnConverted");
  return step;
};
const classOf = (result: ReturnType<typeof generated>, of: (flow: StatementFlow) => boolean) =>
  result.classes
    .filter(({ statement }) =>
      of(result.flows.find((flow) => flow.statement === statement) as StatementFlow),
    )
    .map((item) => item.class);

const t = { name: "t", schema: "public" };
const textLiteral = (value: string) => ({
  _tag: "Literal",
  domain: { kind: "text", values: [value] },
  value,
});
const integerDomain = {
  kind: "integer",
  maximum: "2147483647",
  minimum: "-2147483648",
  precision: { digits: 32, radix: 2 },
} as const;
const integerLiteral = (value: number) => ({
  _tag: "Literal",
  domain: { ...integerDomain, maximum: String(value), minimum: String(value) },
  value,
});
const column = (name: string, table = t) => ({ column: name, table });
/** What an `integer` identity or serial column holds in a new row. */
const generatedValue = {
  _tag: "Convert",
  domain: {
    kind: "integer",
    maximum: "2147483647",
    minimum: "-2147483648",
    precision: { digits: 32, radix: 2 },
  },
  failure: "error",
  from: "bigint",
  kind: "implicit",
  mayError: true,
  to: "integer",
  value: { _tag: "Call", args: [], function: "identity", mayError: false, volatile: true },
};

test("a generated type change gives a guarded ColumnConverted with its USING conversion", () => {
  const result = generated("CREATE TABLE t (c bigint)", "CREATE TABLE t (c integer)");
  assert.deepEqual(guards(result.flows), [{ column: "c", kind: "type_change", table: t }]);
  assert.deepEqual(converted(result.flows), {
    _tag: "ColumnConverted",
    classification: "may_fail",
    column: "c",
    table: t,
    value: {
      _tag: "Convert",
      domain: integerDomain,
      failure: "error",
      from: "bigint",
      kind: "explicit",
      mayError: true,
      to: "integer",
      value: { _tag: "Column", column: "c", table: t },
    },
  });
  assert.deepEqual(
    classOf(result, (flow) => flow._tag === "StructureFlow" || flow.guard !== undefined),
    ["plumbing", "plumbing"],
  );
});

test("a fallback and the loss guard of a conversion are recognized", () => {
  const result = generated("CREATE TABLE t (c double precision)", "CREATE TABLE t (c integer)", {
    type_change_failure: { fallback: { literal: -1 } },
  });
  const { value } = converted(result.flows);
  assert.ok(value._tag === "Case", result.sql);
  assert.deepEqual(value.else, { _tag: "Literal", value: -1 });
  assert.deepEqual(guards(result.flows), [{ column: "c", kind: "type_change", table: t }]);
  assert.deepEqual(
    classOf(result, (flow) => flow._tag === "StructureFlow"),
    ["plumbing"],
  );
});

test("a USING the generator does not write stays Opaque, and so does an edited guard", () => {
  const found = flows(
    `CREATE TABLE t (c bigint, d bigint);
     CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
     INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'type_change_failure: public.t.c count=' || count(*), 1 FROM public.t WHERE c > 0 HAVING count(*) > 0;
     ALTER TABLE t ALTER COLUMN c TYPE integer USING CASE WHEN c IS NULL THEN NULL WHEN false THEN c::integer ELSE 0::integer END;
     ALTER TABLE t ALTER COLUMN d TYPE integer`,
  );
  assert.deepEqual(guards(found), []);
  const [first, second] = steps(found).filter((step) => step._tag === "ColumnConverted");
  assert.deepEqual(first?._tag === "ColumnConverted" && first.value, {
    _tag: "Opaque",
    reads: [column("c")],
  });
  assert.equal(second?._tag === "ColumnConverted" && second.value._tag, "Convert");
});

test("a generated enum retype through text is one guarded conversion", () => {
  const types = "CREATE TYPE s AS ENUM ('a','b'); CREATE TYPE r AS ENUM ('a');";
  const result = generated(`${types} CREATE TABLE t (c s)`, `${types} CREATE TABLE t (c r)`);
  assert.deepEqual(guards(result.flows), [{ column: "c", kind: "type_change", table: t }]);
  const { value } = converted(result.flows);
  assert.deepEqual(value._tag === "Convert" && [value.from, value.to], ["public.s", "public.r"]);
  assert.deepEqual(
    classOf(result, (flow) => flow._tag === "StructureFlow" || flow.guard !== undefined),
    ["plumbing", "plumbing"],
  );
});

test("generated drop guards name their table or column", () => {
  const result = generated(
    "CREATE TABLE t (a integer, b integer); CREATE TABLE u (a integer)",
    "CREATE TABLE t (a integer)",
    { column: { action: "drop_if_empty" }, table: { action: "drop_if_empty" } },
  );
  const u = { name: "u", schema: "public" };
  assert.deepEqual(
    guards(result.flows).toSorted((a, b) => (a.table!.name < b.table!.name ? -1 : 1)),
    [
      { column: "b", kind: "drop", table: t },
      { kind: "drop", table: u },
    ],
    result.sql,
  );
  const found = steps(result.flows);
  assert.ok(found.some((step) => step._tag === "ColumnDropped" && step.column === "b"));
  assert.ok(found.some((step) => step._tag === "TableDropped" && step.table.name === "u"));
  assert.ok(found.some((step) => step._tag === "TableCreated" && step.table.schema === "pg_temp"));
});

test("structural statements give their content steps, one flow per statement and document", () => {
  const first = Effect.runSync(
    dialect.parse("CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (a text DEFAULT 'x', b serial)"),
  );
  const second = Effect.runSync(
    dialect.parse(
      `CREATE INDEX i ON t (a); ALTER TABLE t ADD COLUMN c integer DEFAULT 1;
       ALTER TABLE t RENAME COLUMN c TO d; ALTER TABLE t DROP COLUMN d;
       ALTER TABLE t RENAME TO u; DROP TABLE u; DROP TYPE s`,
    ),
  );
  const found = Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!([first, second])));
  const u = { name: "u", schema: "public" };
  assert.deepEqual(
    found.map((flow) => [
      flow.document,
      flow.statement,
      flow._tag === "StructureFlow" && flow.steps,
    ]),
    [
      [0, 0, []],
      [
        0,
        1,
        [
          {
            _tag: "TableCreated",
            columns: [
              { column: "a", content: textLiteral("x") },
              { column: "b", content: generatedValue },
            ],
            table: t,
          },
        ],
      ],
      [1, 0, []],
      [1, 1, [{ _tag: "ColumnAdded", ...column("c"), content: integerLiteral(1) }]],
      [1, 2, [{ _tag: "ColumnRenamed", from: "c", table: t, to: "d" }]],
      [1, 3, [{ _tag: "ColumnDropped", ...column("d") }]],
      [1, 4, [{ _tag: "TableRenamed", from: t, to: u }]],
      [1, 5, [{ _tag: "TableDropped", table: u }]],
      [1, 6, [{ _tag: "TypeDropped", type: { name: "s", schema: "public" } }]],
    ],
  );
});

const schema = `CREATE TABLE t (id integer, a text, b text DEFAULT 'd');
CREATE TABLE s (id integer, v text);`;
const s = { name: "s", schema: "public" };
const authored = (statement: string) => data(flows(`${schema}\n${statement}`)).at(-1)!;

test("a fill keeps the WHERE reads out of the assignment's reads", () => {
  const flow = authored("UPDATE t SET b = md5(a) WHERE id > 0");
  assert.deepEqual(flow.assignments, [
    { column: "b", value: { _tag: "Opaque", reads: [column("a")] } },
  ]);
  assert.deepEqual(flow.rows, {
    shape: {
      _tag: "Filtered",
      condition: {
        _tag: "Compare",
        left: { _tag: "Column", ...column("id") },
        op: ">",
        right: { _tag: "Literal", value: 0 },
      },
    },
    sources: [t],
  });
  assert.deepEqual(flow.reads, [column("a"), column("id")]);
  assert.deepEqual(flow.sideWrites, []);
  assert.deepEqual([flow.write, flow.target], ["update", t]);
});

test("UPDATE … FROM and DELETE … USING may multiply", () => {
  const update = authored("UPDATE t SET a = s.v FROM s WHERE s.id = t.id");
  assert.deepEqual(update.rows, { shape: { _tag: "MayMultiply" }, sources: [s, t] });
  assert.deepEqual(update.assignments, [
    { column: "a", value: { _tag: "Opaque", reads: [column("v", s)] } },
  ]);
  assert.equal(authored("DELETE FROM t USING s WHERE s.id = t.id").rows.shape._tag, "MayMultiply");
});

test("inserts assign every column", () => {
  const select = authored("INSERT INTO t (id) SELECT id FROM s WHERE v IS NULL");
  assert.deepEqual(select.assignments, [
    { column: "id", value: { _tag: "Column", ...column("id", s) } },
    { column: "a", value: { _tag: "Null" } },
    { column: "b", value: textLiteral("d") },
  ]);
  assert.deepEqual(select.rows, {
    shape: {
      _tag: "Filtered",
      condition: { _tag: "IsNull", negated: false, value: { _tag: "Column", ...column("v", s) } },
    },
    sources: [s],
  });
  assert.equal(authored("INSERT INTO t VALUES (1, 'a')").rows.shape._tag, "Total");
  assert.equal(authored("INSERT INTO t DEFAULT VALUES").rows.shape._tag, "Total");
  for (const sql of [
    "INSERT INTO t (id) SELECT count(*) FROM s",
    "INSERT INTO t (id) SELECT generate_series(1, id) FROM s",
    "INSERT INTO t (id) VALUES (1) ON CONFLICT DO NOTHING",
  ]) {
    assert.equal(authored(sql).rows.shape._tag, "Opaque", sql);
  }
  assert.equal(
    authored("INSERT INTO t (id) SELECT s.id FROM s JOIN t ON t.id = s.id").rows.shape._tag,
    "MayMultiply",
  );
});

test("OVERRIDING SYSTEM VALUE assigns what is supplied, USER VALUE the identity default", () => {
  const identities = `CREATE TABLE t (a int GENERATED ALWAYS AS IDENTITY,
    d int GENERATED BY DEFAULT AS IDENTITY, v text); CREATE TABLE s (id integer, v text);`;
  const assignments = (clause: string, rest = "") =>
    data(
      flows(`${identities}\nINSERT INTO t (a, d, v) ${clause} SELECT id, id, v FROM s${rest}`),
    ).at(-1)!.assignments;
  const supplied = (name: string) => ({ _tag: "Column", ...column(name, s) });
  assert.deepEqual(assignments("OVERRIDING SYSTEM VALUE"), [
    { column: "a", value: supplied("id") },
    { column: "d", value: supplied("id") },
    { column: "v", value: supplied("v") },
  ]);
  assert.deepEqual(assignments("OVERRIDING USER VALUE"), [
    { column: "a", value: generatedValue },
    { column: "d", value: generatedValue },
    { column: "v", value: supplied("v") },
  ]);
});

test("TRUNCATE removes rows; LOCK writes nothing", () => {
  const one = authored("TRUNCATE t");
  assert.deepEqual([one.write, one.target, one.assignments], ["truncate", t, []]);
  const lock = authored("BEGIN; LOCK TABLE t IN ACCESS EXCLUSIVE MODE");
  assert.deepEqual([lock.write, lock.target], ["none", undefined]);
});

test("TRUNCATE gives one flow per truncated table, in list then cascade order", () => {
  const references = `CREATE TABLE a (id integer PRIMARY KEY);
CREATE TABLE c (id integer PRIMARY KEY, b integer);
CREATE TABLE b (id integer PRIMARY KEY, a integer REFERENCES a, self integer REFERENCES b);
ALTER TABLE c ADD FOREIGN KEY (b) REFERENCES b;
CREATE TABLE d (id integer);`;
  const of = (statement: string) =>
    data(flows(`${references}\n${statement}`)).map((flow) => ({
      sources: flow.rows.sources.map((table) => table.name),
      statement: flow.statement,
      target: flow.target?.name,
      write: flow.write,
    }));
  const each = (...names: string[]) =>
    names.map((name) => ({ sources: [name], statement: 5, target: name, write: "truncate" }));
  assert.deepEqual(of("TRUNCATE d, a, d CASCADE"), each("d", "a", "b", "c"));
  assert.deepEqual(of("TRUNCATE c, b, a"), each("c", "b", "a"));
  assert.deepEqual(of("TRUNCATE d RESTART IDENTITY"), each("d"));
  assert.deepEqual(of("TRUNCATE d CONTINUE IDENTITY"), each("d"));
});

test("the generated drop-guard lock is a StructureFlow with no step and no authored entry", () => {
  const result = generated("CREATE TABLE t (a integer, b integer)", "CREATE TABLE t (a integer)", {
    column: { action: "drop_if_empty" },
  });
  // `sql` parses to one statement per flow, in order.
  const at = Effect.runSync(dialect.parse(result.sql)).findIndex(
    (statement) => statement._tag === "LockTable",
  );
  const lock = result.flows[at]!;
  assert.ok(lock && lock._tag === "StructureFlow", result.sql);
  assert.deepEqual(lock.steps, [], result.sql);
  assert.deepEqual(
    result.classes.filter(({ class: kind }) => kind === "authored"),
    [],
    result.sql,
  );
  assert.ok(
    !result.classes.some(
      ({ document, statement }) => document === lock.document && statement === lock.statement,
    ),
    result.sql,
  );
});

test("only the generated LOCK TABLE is a structure flow; other locks stay write-none data", () => {
  for (const sql of [
    "LOCK TABLE t IN ACCESS EXCLUSIVE MODE",
    "LOCK TABLE public.t IN SHARE MODE",
    "LOCK TABLE ONLY public.t IN ACCESS EXCLUSIVE MODE",
    "LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE NOWAIT",
    "LOCK TABLE public.t, public.s IN ACCESS EXCLUSIVE MODE",
  ]) {
    const flow = authored(`BEGIN; ${sql}`);
    assert.deepEqual([flow.write, flow.target], ["none", undefined], sql);
  }
  const lockFlow = flows(`${schema}\nBEGIN; LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE`).at(-1)!;
  assert.equal(lockFlow._tag, "StructureFlow");
  assert.deepEqual(steps([lockFlow]), []);
});

test("reads that cannot be enumerated are every table with opaque rows", () => {
  for (const sql of [
    "CREATE VIEW w AS SELECT lower('A'); INSERT INTO s (v) SELECT * FROM w",
    "CREATE FUNCTION f() RETURNS text LANGUAGE sql AS 'SELECT a FROM t'; UPDATE s SET v = f()",
  ]) {
    const flow = authored(sql);
    assert.equal(flow.reads, "every table", sql);
    assert.equal(flow.rows.shape._tag, "Opaque", sql);
  }
});

test("a statement that does not resolve fails as toDatabaseSchema does", () => {
  const ast = Effect.runSync(dialect.parse(`${schema}\nUPDATE t SET missing = 1`));
  assert.deepEqual(
    Effect.runSync(Effect.flip(dialect.toDataFlow!(ast))),
    Effect.runSync(Effect.flip(dialect.toDatabaseSchema(ast))),
  );
});

const sideWrites = (sql: string) => data(flows(sql)).at(-1)!.sideWrites;
const parent = "CREATE TABLE p (id integer PRIMARY KEY, a text, b text);";
const onP = (name: string) => ({ name, schema: "public" });
const log = (event: string) => `${parent} CREATE TABLE audit (id integer);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit VALUES (1); RETURN NEW; END $$;
CREATE TRIGGER log AFTER ${event} ON p EXECUTE FUNCTION f();`;
const child = (action: string) =>
  `${parent} CREATE TABLE c (p integer REFERENCES p (id) ${action});`;

test("a fired trigger writes every table: its function is not modeled", () => {
  const fill = "UPDATE p SET a = b;";
  assert.equal(sideWrites(`${log("UPDATE")} ${fill}`), "every table");
  assert.equal(sideWrites(`${log("UPDATE OF a")} ${fill}`), "every table");
  assert.deepEqual(sideWrites(`${log("UPDATE OF b")} ${fill}`), []);
  assert.deepEqual(sideWrites(`${log("DELETE")} ${fill}`), []);
  assert.equal(sideWrites(`${log("INSERT")} INSERT INTO p (id) VALUES (1);`), "every table");
  assert.equal(
    sideWrites(
      `${log("UPDATE")} INSERT INTO p (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 'x';`,
    ),
    "every table",
  );
  assert.equal(sideWrites(`${log("TRUNCATE")} TRUNCATE p;`), "every table");
});

test("foreign-key actions report the child tables", () => {
  const update = "UPDATE p SET id = 2;";
  const remove = "DELETE FROM p;";
  assert.deepEqual(sideWrites(`${child("ON UPDATE CASCADE")} ${update}`), [onP("c")]);
  assert.deepEqual(sideWrites(`${child("ON DELETE SET NULL")} ${remove}`), [onP("c")]);
  // The flow of `p`; `CASCADE` adds one of `c`.
  const [truncated] = data(flows(`${child("ON DELETE CASCADE")} TRUNCATE p CASCADE;`));
  assert.deepEqual(truncated!.sideWrites, [onP("c")]);
  assert.deepEqual(sideWrites(`${child("ON DELETE SET NULL")} ${update}`), []);
  assert.deepEqual(sideWrites(`${child("ON DELETE RESTRICT ON UPDATE NO ACTION")} ${remove}`), []);
});

test("ON DELETE SET NULL (columns) writes only the listed columns of the child", () => {
  const keyed = "CREATE TABLE q (a integer, b integer, PRIMARY KEY (a, b));";
  const on = (columns: string, trigger: string) => `${keyed}
CREATE TABLE d (a integer, b integer, FOREIGN KEY (a, b) REFERENCES q ON DELETE SET NULL${columns});
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER log AFTER UPDATE OF ${trigger} ON d FOR EACH ROW EXECUTE FUNCTION f();
DELETE FROM q;`;
  // The listed column is written, so its trigger fires; a trigger on the other column does not.
  assert.equal(sideWrites(on(" (b)", "b")), "every table");
  assert.deepEqual(sideWrites(on(" (b)", "a")), [onP("d")]);
  // Without a list the action sets every column of the key.
  assert.equal(sideWrites(on("", "a")), "every table");
  assert.equal(sideWrites(on(" (a, b)", "a")), "every table");
  // SET DEFAULT with a list writes the same columns.
  assert.deepEqual(sideWrites(on(" (b)", "a").replace("SET NULL", "SET DEFAULT")), [onP("d")]);
});

test("a key WITHOUT OVERLAPS is not a unique key on its columns", () => {
  const schema = `CREATE EXTENSION btree_gist;
CREATE TABLE k (a integer, r int4range, PRIMARY KEY (a, r WITHOUT OVERLAPS));
CREATE TABLE m (a integer, r int4range, UNIQUE (a, r WITHOUT OVERLAPS));
CREATE TABLE u (a integer, r int4range, PRIMARY KEY (a, r));
CREATE TABLE t (a integer, r int4range, v text);`;
  const shape = (source: string) =>
    data(
      flows(
        `${schema}\nUPDATE t SET v = 'z' FROM ${source} WHERE ${source}.a = t.a AND ${source}.r = t.r`,
      ),
    ).at(-1)!.rows.shape._tag;
  // A plain key matches each updated row at most once: the update is filtered, not opaque.
  assert.equal(shape("u"), "Filtered");
  // The same columns as a key WITHOUT OVERLAPS (equal ranges aside, rows may overlap): not a key.
  assert.notEqual(shape("k"), "Filtered");
  assert.notEqual(shape("m"), "Filtered");
});

test("what an action writes fires further ones", () => {
  const chain = `${child("ON DELETE CASCADE")}
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END $$;
CREATE TRIGGER log AFTER DELETE ON c EXECUTE FUNCTION f();`;
  assert.equal(sideWrites(`${chain} DELETE FROM p;`), "every table");
});

test("a disabled or replica trigger does not fire, an always or origin one does (D8.4)", () => {
  const written = (action: string) =>
    `${log("UPDATE")} ALTER TABLE p ${action}; UPDATE p SET a = b;`;
  const costs = (sql: string) =>
    data(flows(sql))
      .at(-1)!
      .costs?.flatMap((item) => (item._tag === "TriggersFire" ? [item] : []));
  for (const [action, fires] of [
    ["DISABLE TRIGGER log", false],
    ["ENABLE REPLICA TRIGGER log", false],
    ["DISABLE TRIGGER USER", false],
    ["DISABLE TRIGGER ALL", false],
    ["ENABLE ALWAYS TRIGGER log", true],
    ["ENABLE TRIGGER log", true],
    ["DISABLE TRIGGER ALL, ENABLE TRIGGER USER", true],
    ["DISABLE TRIGGER log, ENABLE TRIGGER log", true],
  ] as const) {
    assert.deepEqual(sideWrites(written(action)), fires ? "every table" : [], action);
    // `TriggersFire` lists the triggers that fire, none when none does.
    assert.deepEqual(
      costs(written(action))?.map(({ triggers }) => triggers) ?? [],
      fires ? [["log"]] : [],
      action,
    );
  }
  // Only the table's own triggers: `ALL` on another table leaves `log` firing.
  assert.equal(
    sideWrites(`${log("UPDATE")} ALTER TABLE audit DISABLE TRIGGER ALL; UPDATE p SET a = b;`),
    "every table",
  );
});

test("DISABLE TRIGGER ALL on the referenced table removes the cascade side write (D8.4)", () => {
  const remove = "DELETE FROM p;";
  const cascade = child("ON DELETE CASCADE");
  assert.deepEqual(sideWrites(`${cascade} ${remove}`), [onP("c")]);
  assert.deepEqual(sideWrites(`${cascade} ALTER TABLE p DISABLE TRIGGER ALL; ${remove}`), []);
  assert.deepEqual(sideWrites(`${cascade} ALTER TABLE p ENABLE TRIGGER ALL; ${remove}`), [
    onP("c"),
  ]);
  // The check side lives on the referencing table: `ALL` there leaves the action running.
  assert.deepEqual(sideWrites(`${cascade} ALTER TABLE c DISABLE TRIGGER ALL; ${remove}`), [
    onP("c"),
  ]);
  // `USER` does not reach the internal triggers.
  assert.deepEqual(sideWrites(`${cascade} ALTER TABLE p DISABLE TRIGGER USER; ${remove}`), [
    onP("c"),
  ]);
  // A foreign key created again is enabled.
  assert.deepEqual(
    sideWrites(
      `${cascade} ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p (id) ON DELETE CASCADE; ${remove}`,
    ),
    [onP("c")],
  );
});

test("no trigger and no action gives no side write", () => {
  assert.deepEqual(sideWrites(`${parent} DELETE FROM p;`), []);
});

test("generated columns are marked, recomputed and materialized", () => {
  const [create, add, ...rest] = steps(
    flows(`CREATE TABLE t (b text, a text, g text GENERATED ALWAYS AS (a || b || a) STORED);
ALTER TABLE t ADD COLUMN h text GENERATED ALWAYS AS (upper(b)) STORED;
ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (lower(a));
ALTER TABLE t ALTER COLUMN g SET EXPRESSION AS (NULL::text);
ALTER TABLE t ALTER COLUMN h DROP EXPRESSION;`),
  );
  assert.ok(create?._tag === "TableCreated" && add?._tag === "ColumnAdded");
  assert.deepEqual(
    create.columns.map((item) => item.generated),
    [undefined, undefined, { reads: ["a", "b"] }],
  );
  assert.deepEqual(add.generated, { reads: ["b"] });
  assert.deepEqual(rest, [
    { _tag: "ColumnRecomputed", ...column("g"), reads: ["a"] },
    { _tag: "ColumnRecomputed", ...column("g"), reads: [] },
    { _tag: "ColumnMaterialized", ...column("h") },
  ]);
});

test("a generation that copies a column of the same type is that column", () => {
  const [, , add, materialized, dropped] = steps(
    flows(`CREATE TABLE t (c text);
ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c;
ALTER TABLE t ADD COLUMN c text GENERATED ALWAYS AS (__uncutsql_old_c) STORED;
ALTER TABLE t ALTER COLUMN c DROP EXPRESSION;
ALTER TABLE t DROP COLUMN __uncutsql_old_c;`),
  );
  const old = column("__uncutsql_old_c");
  assert.deepEqual(add, {
    _tag: "ColumnAdded",
    ...column("c"),
    content: { _tag: "Column", ...old },
    generated: { reads: [old.column] },
  });
  assert.deepEqual(materialized, { _tag: "ColumnMaterialized", ...column("c") });
  assert.deepEqual(dropped, { _tag: "ColumnDropped", ...old });
});

test("ADD COLUMN IF NOT EXISTS of a column the statement drops first adds it after the drop", () => {
  const [, dropped, added] = steps(
    flows(`CREATE TABLE t (a integer, b integer);
ALTER TABLE t DROP COLUMN b, ADD COLUMN IF NOT EXISTS b text;`),
  );
  assert.deepEqual(dropped, { _tag: "ColumnDropped", ...column("b") });
  assert.ok(added?._tag === "ColumnAdded" && added.column === "b", JSON.stringify(added));
});

test("any other generation stays unknown, a copy across types too", () => {
  const [, ...added] = steps(
    flows(`CREATE TABLE t (n numeric);
ALTER TABLE t ADD COLUMN i integer GENERATED ALWAYS AS (n) STORED;
ALTER TABLE t ADD COLUMN m numeric GENERATED ALWAYS AS (n + 1) STORED;`),
  );
  assert.deepEqual(
    added.map((step) => step._tag === "ColumnAdded" && step.content._tag),
    ["Opaque", "Opaque"],
  );
});

test("the generated phase 6a release is a recomputation that reads nothing", () => {
  const declared = (returns: string) =>
    `CREATE FUNCTION k(integer) RETURNS ${returns} LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (k(a)) STORED)`;
  const result = generated(declared("integer"), declared("bigint"));
  assert.deepEqual(
    steps(result.flows),
    [
      { _tag: "ColumnRecomputed", ...column("g"), reads: [] },
      { _tag: "ColumnRecomputed", ...column("g"), reads: ["a"] },
    ],
    result.sql,
  );
  assert.deepEqual(result.classes, []);
});

test("COMMIT empties the ON COMMIT DELETE ROWS temporary tables and keeps the others", () => {
  const temporary = (clause: string) =>
    `BEGIN; CREATE TEMP TABLE x (a integer) ${clause}; INSERT INTO x (a) VALUES (1); COMMIT;`;
  const at = (sql: string) => {
    const found = flows(sql).filter(
      (flow) => flow._tag === "DataFlow" && flow.write === "truncate",
    );
    return found.map((flow) => (flow as DataFlow).target);
  };
  assert.deepEqual(at(temporary("ON COMMIT DELETE ROWS")), [{ name: "x", schema: "pg_temp" }]);
  assert.deepEqual(at(temporary("ON COMMIT PRESERVE ROWS")), []);
  assert.deepEqual(at(temporary("")), []);
  assert.deepEqual(at(temporary("ON COMMIT DROP")), []);
  assert.deepEqual(
    at("BEGIN; CREATE TEMP TABLE y ON COMMIT DELETE ROWS AS SELECT 1 AS a; COMMIT;"),
    [{ name: "y", schema: "pg_temp" }],
  );
});

test("a NOT ENFORCED foreign key adds no side write; a NOT VALID one still does (D8)", () => {
  const remove = "DELETE FROM p;";
  const keyed = (state: string) => child(`ON DELETE CASCADE ${state}`);
  assert.deepEqual(sideWrites(`${keyed("")} ${remove}`), [onP("c")]);
  assert.deepEqual(sideWrites(`${keyed("NOT ENFORCED")} ${remove}`), []);
  assert.deepEqual(
    sideWrites(
      `${child("")} ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p (id) ON DELETE CASCADE NOT VALID; ${remove}`,
    ),
    [onP("c")],
  );
  assert.deepEqual(
    sideWrites(`${keyed("")} ALTER TABLE c ALTER CONSTRAINT c_p_fkey NOT ENFORCED; ${remove}`),
    [],
  );
});

test("NOT VALID and NOT ENFORCED scan nothing; VALIDATE and ENFORCED scan (D8.5)", () => {
  const reasons = (sql: string) => {
    const last = flows(
      `CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE t (a integer, p integer); ${sql}`,
    ).at(-1)!;
    return (last._tag === "StructureFlow" ? (last.costs ?? []) : []).flatMap((item) =>
      item._tag === "Scan" ? [item.reason] : [],
    );
  };
  const add = "ALTER TABLE t ADD CONSTRAINT k FOREIGN KEY (p) REFERENCES p (id)";
  assert.deepEqual(reasons(`${add};`), ["foreign key"]);
  assert.deepEqual(reasons(`${add} NOT VALID;`), []);
  assert.deepEqual(reasons(`${add} NOT ENFORCED;`), []);
  assert.deepEqual(reasons(`${add} NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT k;`), [
    "foreign key",
  ]);
  assert.deepEqual(reasons(`${add} NOT ENFORCED; ALTER TABLE t ALTER CONSTRAINT k ENFORCED;`), [
    "foreign key",
  ]);
  const check = "ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0)";
  assert.deepEqual(reasons(`${check} NOT VALID;`), []);
  assert.deepEqual(reasons(`${check} NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;`), ["check"]);
  assert.deepEqual(
    reasons(
      `ALTER TABLE t ADD CONSTRAINT n NOT NULL a NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT n;`,
    ),
    ["not null"],
  );
  // A valid constraint validates without a scan.
  assert.deepEqual(reasons(`${check}; ALTER TABLE t VALIDATE CONSTRAINT c;`), []);
});

// ADR 0061 Decision 8.2: the volatile-call rule reads every call a statement runs.
test("a volatile call reached through a default, a view, a CHECK, a domain or an aggregate", () => {
  const routine = (volatility: string) =>
    `CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql ${volatility} AS 'SELECT x';`;
  const last = (sql: string) => flows(sql).at(-1) as DataFlow;
  const cases: Record<string, (volatility: string) => string> = {
    aggregate: (volatility) =>
      `${routine(volatility).replace("f(x integer)", "f(s integer, x integer)")}
       CREATE AGGREGATE g(integer) (SFUNC = f, STYPE = integer);
       CREATE TABLE t (a integer); SELECT g(a) FROM t;`,
    check: (volatility) =>
      `${routine(volatility)} CREATE TABLE t (a integer CHECK (f(a) > 0)); INSERT INTO t VALUES (1);`,
    default: (volatility) =>
      `${routine(volatility)} CREATE TABLE t (a integer, b integer DEFAULT f(1));
       INSERT INTO t (a) VALUES (1);`,
    defaultInUpdate: (volatility) =>
      `${routine(volatility)} CREATE TABLE t (a integer, b integer DEFAULT f(1));
       UPDATE t SET b = DEFAULT;`,
    domain: (volatility) =>
      `${routine(volatility)} CREATE DOMAIN d AS integer CHECK (f(VALUE) > 0);
       CREATE TABLE t (a d); INSERT INTO t VALUES (1);`,
    tableCheck: (volatility) =>
      `${routine(volatility)} CREATE TABLE t (a integer, CHECK (f(a) > 0)); UPDATE t SET a = 2;`,
    view: (volatility) =>
      `${routine(volatility)} CREATE TABLE t (a integer);
       CREATE VIEW w AS SELECT f(a) AS c FROM t; CREATE VIEW v AS SELECT c FROM w; SELECT * FROM v;`,
  };
  for (const [name, make] of Object.entries(cases)) {
    const volatile = last(make("VOLATILE"));
    assert.equal(volatile.sideWrites, "every table", name);
    // STABLE and IMMUTABLE keep today's flows: only the side writes differ.
    for (const volatility of ["STABLE", "IMMUTABLE"]) {
      assert.deepEqual(last(make(volatility)), { ...volatile, sideWrites: [] }, name);
    }
  }
  // A volatile default of a column the statement lists is not filled; a materialized view's query
  // is not run by a read.
  assert.deepEqual(
    last(
      `${routine("VOLATILE")} CREATE TABLE t (a integer, b integer DEFAULT f(1));
       INSERT INTO t (a, b) VALUES (1, 2);`,
    ).sideWrites,
    [],
  );
  assert.deepEqual(
    last(
      `${routine("VOLATILE")} CREATE TABLE t (a integer);
       CREATE MATERIALIZED VIEW w AS SELECT f(a) AS c FROM t; SELECT * FROM w;`,
    ).sideWrites,
    [],
  );
});

// ADR 0073 Decisions 3.3 and 3.4: a declared operator is a call of its function.
test("a declared operator runs its function: volatile gives side writes, its condition is opaque", () => {
  const declared = (volatility: string) =>
    `CREATE FUNCTION same(a integer, b integer) RETURNS boolean LANGUAGE sql ${volatility} AS 'SELECT a = b';
     CREATE OPERATOR === (FUNCTION = same, LEFTARG = integer, RIGHTARG = integer);
     CREATE FUNCTION same(a text, b integer) RETURNS boolean LANGUAGE sql ${volatility} AS 'SELECT true';
     CREATE OPERATOR = (FUNCTION = same, LEFTARG = text, RIGHTARG = integer);
     CREATE TABLE t (a integer, c text);`;
  const last = (sql: string) => flows(sql).at(-1) as DataFlow;
  const select = (volatility: string) => last(`${declared(volatility)} SELECT a === 1 FROM t;`);
  assert.equal(select("VOLATILE").sideWrites, "every table");
  assert.deepEqual(select("STABLE"), { ...select("VOLATILE"), sideWrites: [] });
  // The same rule for the condition of a write and for `OPERATOR(schema.op)`.
  assert.equal(
    last(`${declared("VOLATILE")} DELETE FROM t WHERE a OPERATOR(public.===) 1;`).sideWrites,
    "every table",
  );
  const shape = last(`${declared("IMMUTABLE")} DELETE FROM t WHERE a === 1;`).rows.shape;
  assert.deepEqual(shape, {
    _tag: "Filtered",
    condition: {
      _tag: "OpaqueCondition",
      reads: [{ column: "a", table: { name: "t", schema: "public" } }],
    },
  });
  // A declared `=` for other operands makes every `=` opaque: sound before exact.
  assert.equal(
    (
      last(`${declared("IMMUTABLE")} DELETE FROM t WHERE a = 1;`).rows.shape as {
        condition: { _tag: string };
      }
    ).condition._tag,
    "OpaqueCondition",
  );
  // Without a declared operator of the name, the comparison keeps its lowering.
  assert.equal(
    (
      last(`${declared("IMMUTABLE")} DELETE FROM t WHERE a <> 1;`).rows.shape as {
        condition: { _tag: string };
      }
    ).condition._tag,
    "Compare",
  );
});

// ADR 0073 Decision 5.3: a cast WITH FUNCTION is a call of its function, as an operator is.
test("a declared cast runs its function: volatile gives side writes", () => {
  const declared = (volatility: string, context: string) =>
    `CREATE TYPE e AS ENUM ('a', 'b');
     CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql ${volatility} AS 'SELECT 1';
     CREATE CAST (e AS integer) WITH FUNCTION ef(e)${context};
     CREATE TABLE t (a e, n integer);`;
  const last = (sql: string) => flows(sql).at(-1) as DataFlow;
  // An assignment or implicit cast may run in any statement; an explicit one where a cast is written.
  assert.equal(
    last(`${declared("VOLATILE", " AS ASSIGNMENT")} SELECT n FROM t;`).sideWrites,
    "every table",
  );
  assert.equal(
    last(`${declared("VOLATILE", "")} SELECT a::integer FROM t;`).sideWrites,
    "every table",
  );
  assert.deepEqual(last(`${declared("VOLATILE", "")} SELECT n FROM t;`).sideWrites, []);
  assert.deepEqual(last(`${declared("STABLE", " AS ASSIGNMENT")} SELECT n FROM t;`).sideWrites, []);
  // A cast without a function runs none.
  assert.deepEqual(
    last(`CREATE TYPE e AS ENUM ('a'); CREATE TABLE t (n integer); SELECT n::integer FROM t;`)
      .sideWrites,
    [],
  );
});

test("ALTER COLUMN TYPE through a declared assignment cast converts the column opaquely", () => {
  const declared = `CREATE TYPE e AS ENUM ('a', 'b');
     CREATE FUNCTION ef(e) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
     CREATE CAST (e AS integer) WITH FUNCTION ef(e) AS ASSIGNMENT;
     CREATE TABLE t (v e);`;
  const flow = flows(`${declared} ALTER TABLE t ALTER COLUMN v TYPE integer;`).at(
    -1,
  ) as unknown as {
    readonly steps: readonly {
      readonly _tag: string;
      readonly classification?: string;
      readonly value?: { readonly _tag: string };
    }[];
  };
  const [step] = flow.steps.filter((item) => item._tag === "ColumnConverted");
  assert.equal(step?.value?._tag, "Opaque");
  assert.equal(step?.classification, "both");
});

test("a volatile call under a foreign-key action", () => {
  const routine = (volatility: string) =>
    `CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql ${volatility} AS 'SELECT x';`;
  const last = (sql: string) => flows(sql).at(-1) as DataFlow;
  const setDefault = (volatility: string, action = "ON DELETE SET DEFAULT") =>
    `${routine(volatility)} CREATE TABLE parent (id integer PRIMARY KEY);
     CREATE TABLE child (pid integer DEFAULT f(1) REFERENCES parent ${action});
     DELETE FROM parent;`;
  assert.equal(last(setDefault("VOLATILE")).sideWrites, "every table");
  assert.equal(last(setDefault("VOLATILE", "ON DELETE SET NULL")).sideWrites.length, 1);
  assert.equal(last(setDefault("STABLE")).sideWrites.length, 1);
  assert.notEqual(last(setDefault("STABLE")).sideWrites, "every table");
  // RESTRICT and NOT ENFORCED run no action.
  for (const action of ["ON DELETE RESTRICT", "ON DELETE SET DEFAULT NOT ENFORCED"]) {
    assert.deepEqual(last(setDefault("VOLATILE", action)).sideWrites, []);
  }
  const updated = (volatility: string) =>
    `${routine(volatility)} CREATE TABLE parent (id integer PRIMARY KEY);
     CREATE TABLE child (pid integer REFERENCES parent ON UPDATE CASCADE, CHECK (f(pid) > 0));
     UPDATE parent SET id = id + 1;`;
  assert.equal(last(updated("VOLATILE")).sideWrites, "every table");
  assert.notEqual(last(updated("STABLE")).sideWrites, "every table");
  const deep = (volatility: string) =>
    `${routine(volatility)} CREATE TABLE parent (id integer PRIMARY KEY);
     CREATE TABLE child (id integer PRIMARY KEY, pid integer REFERENCES parent ON DELETE CASCADE);
     CREATE TABLE grandchild (cid integer DEFAULT f(1) REFERENCES child ON DELETE SET DEFAULT);
     DELETE FROM parent;`;
  assert.equal(last(deep("VOLATILE")).sideWrites, "every table");
  assert.notEqual(last(deep("STABLE")).sideWrites, "every table");
  // A cycle terminates.
  assert.notEqual(
    last(
      `CREATE TABLE t (id integer PRIMARY KEY, up integer REFERENCES t ON DELETE CASCADE);
       DELETE FROM t;`,
    ).sideWrites,
    "every table",
  );
});

test("a built-in support function takes its volatility from the catalog", () => {
  const sideWrites = (support: string) =>
    (
      flows(
        `CREATE AGGREGATE g(integer) (SFUNC = ${support}, STYPE = integer);
         CREATE TABLE t (a integer); SELECT g(a) FROM t;`,
      ).at(-1) as DataFlow
    ).sideWrites;
  assert.deepEqual(sideWrites("int4pl"), []);
});

const foreignBase = `CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;
CREATE FOREIGN TABLE ft (id integer NOT NULL, n integer CHECK (n > 0)) SERVER s;
CREATE TABLE t (id integer, n integer);
CREATE FUNCTION tf() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO t VALUES (1, 1); RETURN NEW; END $$;
CREATE TRIGGER g AFTER INSERT ON ft FOR EACH ROW EXECUTE FUNCTION tf();
CREATE TABLE p (id integer, n integer) PARTITION BY RANGE (id);
CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
CREATE FOREIGN TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) SERVER s;
`;
const foreignLast = (sql: string, count = 1) =>
  flows(`${foreignBase}${sql}`).slice(-count) as readonly StatementFlow[];

test("a read of a foreign table is opaque, also after a write to it (ADR 0073 Decision 9.3)", () => {
  const [, read] = foreignLast(
    "INSERT INTO ft VALUES (1, 2); INSERT INTO t SELECT id, n FROM ft WHERE n > 1;",
    2,
  ) as readonly [DataFlow, DataFlow];
  assert.deepEqual(read.rows.shape, { _tag: "Opaque" });
  assert.deepEqual(
    read.assignments.map((item) => item.value._tag),
    ["Opaque", "Opaque"],
  );
  assert.deepEqual(
    read.rows.sources.map((item) => item.name),
    ["ft"],
  );
  // Through a view, a CTE and a join.
  for (const query of [
    "CREATE VIEW v AS SELECT id, n FROM ft; INSERT INTO t SELECT id, n FROM v;",
    "INSERT INTO t WITH c AS (SELECT id, n FROM ft) SELECT id, n FROM c;",
    "INSERT INTO t SELECT ft.id, ft.n FROM ft JOIN t u ON u.id = ft.id;",
    "INSERT INTO t SELECT id, n FROM ONLY ft;",
  ]) {
    const [flow] = foreignLast(query) as readonly [DataFlow];
    assert.deepEqual(flow.rows.shape, { _tag: "Opaque" }, query);
    assert.deepEqual(
      flow.assignments.map((item) => item.value._tag),
      ["Opaque", "Opaque"],
      query,
    );
  }
});

test("a write on a foreign table has it as target and writes no local table (Decision 9.4)", () => {
  const written = (sql: string) => foreignLast(sql)[0] as DataFlow;
  for (const [sql, write] of [
    ["UPDATE ft SET n = 1;", "update"],
    ["DELETE FROM ft WHERE id = 1;", "delete"],
    ["TRUNCATE ft;", "truncate"],
  ] as const) {
    const flow = written(sql);
    assert.equal(flow.write, write);
    assert.equal(flow.target?.name, "ft");
    assert.equal(flow.mayAbort, true);
    assert.deepEqual(flow.sideWrites, [], sql);
  }
  const insert = written("INSERT INTO ft VALUES (1, 2);");
  assert.equal(insert.target?.name, "ft");
  assert.equal(insert.mayAbort, true);
  assert.deepEqual(
    insert.assignments.map((item) => item.column),
    ["id", "n"],
  );
});

test("a local trigger on a foreign table is a side write, the foreign table itself is none", () => {
  const insert = foreignLast("INSERT INTO ft VALUES (1, 2);")[0] as DataFlow;
  assert.equal(insert.sideWrites, "every table");
  assert.deepEqual(
    insert.costs?.map((cost) => cost._tag),
    ["TriggersFire"],
  );
  assert.deepEqual((foreignLast("INSERT INTO t VALUES (1, 2);")[0] as DataFlow).sideWrites, []);
});

test("a write routed to a foreign partition is a flow of that partition with no side write", () => {
  const [local, foreign] = foreignLast(
    "UPDATE p SET n = 5 WHERE id = 3;",
    2,
  ) as readonly DataFlow[];
  assert.deepEqual([local!.target?.name, foreign!.target?.name], ["p1", "p2"]);
  assert.deepEqual([local!.sideWrites, foreign!.sideWrites], [[], []]);
  const routed = flows(`${foreignBase}INSERT INTO p VALUES (12, 1);`).slice(-2) as DataFlow[];
  assert.deepEqual(
    routed.map((flow) => flow.target?.name),
    ["p1", "p2"],
  );
});

test("dropping, recreating or changing a foreign table loses and converts no local data (Decision 9.5)", () => {
  const steps = (sql: string) =>
    (foreignLast(sql)[0] as { steps: readonly StructureStep[] }).steps.map((step) => step._tag);
  for (const sql of [
    "DROP FOREIGN TABLE ft;",
    "DROP SERVER s CASCADE;",
    "DROP FOREIGN DATA WRAPPER w CASCADE;",
    "ALTER FOREIGN TABLE ft ALTER COLUMN n TYPE bigint;",
    "ALTER FOREIGN TABLE ft DROP COLUMN n;",
  ]) {
    assert.deepEqual(steps(sql), [], sql);
  }
  // The foreign partition is no loss when its parent goes; the local one is.
  assert.deepEqual(steps("DROP TABLE p;"), ["TableDropped", "TableDropped"]);
  assert.deepEqual(steps("DROP SCHEMA public CASCADE;"), [
    "TableDropped",
    "TableDropped",
    "TableDropped",
  ]);
  assert.deepEqual(steps("ALTER TABLE p ALTER COLUMN n TYPE bigint;"), [
    "ColumnConverted",
    "ColumnConverted",
  ]);
});

test("no loss or fit question for dropping, recreating or retyping a foreign table", () => {
  const ask = (before: string, after: string) =>
    Effect.runSync(prepareMigrationDecisions(model(before), model(after), dialect.typeChange))
      .decisions;
  const head = "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w;";
  const table = (type: string, server = "s") =>
    `CREATE FOREIGN TABLE ft (id integer, n ${type}) SERVER ${server};`;
  const two = `${head} CREATE SERVER s2 FOREIGN DATA WRAPPER w;`;
  assert.deepEqual(ask(`${head} ${table("integer")}`, head), []);
  assert.deepEqual(ask(`${head} ${table("integer")}`, `${head} ${table("text")}`), []);
  assert.deepEqual(ask(`${two} ${table("integer")}`, `${two} ${table("integer", "s2")}`), []);
  assert.deepEqual(
    ask(`${head} ${table("integer")}`, `${head} CREATE FOREIGN TABLE ft (id integer) SERVER s;`),
    [],
  );
  // A local table still asks, also when it becomes foreign (Decision 9.6); the reverse asks nothing.
  assert.notDeepEqual(ask("CREATE TABLE t (id integer);", ""), []);
  const foreign = `${head} CREATE FOREIGN TABLE t (id integer) SERVER s;`;
  assert.equal(ask(`${head} CREATE TABLE t (id integer);`, foreign).length, 1);
  assert.deepEqual(ask(foreign, `${head} CREATE TABLE t (id integer);`), []);
});
