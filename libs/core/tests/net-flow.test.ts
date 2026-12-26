// Net flow by composition (ADR 0048 Decision 4), on hand-written flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { backedUpdateOf, statementGroups, valueReads } from "../src/data-flow.ts";
import type {
  ColumnRef,
  Condition,
  DatabaseSchema,
  DataFlow,
  RowShape,
  StatementFlow,
  StructureStep,
  TableIdentity,
  ValueExpression,
  VersionedColumnRef,
} from "../src/index.ts";
import { composeFlows } from "../src/net-flow.ts";
import type { NetTable } from "../src/net-flow.ts";

const table = (name: string, columns: readonly string[]) => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: "text",
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const schema = {
  tables: [table("users", ["id", "full_name", "nick"]), table("log", ["line"])],
} as unknown as DatabaseSchema;

const users = { name: "users" };
const log = { name: "log" };
const fresh = { name: "__new_users" };

const ref = (column: string, from: TableIdentity = users): ColumnRef => ({ column, table: from });
const column = (name: string, from: TableIdentity = users): ValueExpression => ({
  _tag: "Column",
  ...ref(name, from),
});
const opaque = (...reads: ColumnRef[]): ValueExpression => ({ _tag: "Opaque", reads });
const literal = (value: string): ValueExpression => ({ _tag: "Literal", value });
const empty: ValueExpression = { _tag: "Null" };
const lower = (value: ValueExpression): ValueExpression => ({
  _tag: "Call",
  args: [value],
  function: "lower",
  mayError: false,
  volatile: false,
});
const isNull = (value: ValueExpression): Condition => ({ _tag: "IsNull", negated: false, value });
const when = (
  condition: Condition,
  value: ValueExpression,
  otherwise: ValueExpression,
): ValueExpression => ({
  _tag: "Case",
  // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
  branches: [{ then: value, when: condition }],
  else: otherwise,
});
const total: RowShape = { _tag: "Total" };
const opaqueRows: RowShape = { _tag: "Opaque" };
const filtered = (condition: Condition): RowShape => ({ _tag: "Filtered", condition });
const not = (condition: Condition): Condition => ({ _tag: "Not", condition });
const and = (...conditions: Condition[]): Condition => ({ _tag: "And", conditions });

const data = (extra: Partial<DataFlow>): DataFlow => ({
  _tag: "DataFlow",
  assignments: [],
  mayAbort: false,
  reads: [],
  rows: { shape: total, sources: [users] },
  sideWrites: [],
  statement: 0,
  target: users,
  write: "update",
  ...extra,
});
const assigned = (values: Record<string, ValueExpression>) =>
  Object.entries(values).map(([name, value]) => ({ column: name, value }));
const update = (values: Record<string, ValueExpression>, shape: RowShape = total) =>
  data({ assignments: assigned(values), rows: { shape, sources: [users] } });
const insert = (
  values: Record<string, ValueExpression>,
  into: TableIdentity = users,
  sources: readonly TableIdentity[] = [],
  shape: RowShape = total,
) =>
  data({
    assignments: assigned(values),
    rows: { shape, sources },
    target: into,
    write: "insert",
  });
const remove = (shape: RowShape, write: "delete" | "truncate" = "delete") =>
  data({ rows: { shape, sources: [users] }, write });
const structure = (...steps: StructureStep[]): StatementFlow => ({
  _tag: "StructureFlow",
  statement: 0,
  steps,
});

/** The net flow of a file whose statements are `flows`, numbered in order. */
const compose = (...flows: StatementFlow[]) =>
  composeFlows({ flows: flows.map((flow, statement) => ({ ...flow, statement })), schema });
const find = (net: readonly NetTable[], name: string) =>
  net.find((item) => item.table.name === name)!;
const usersAfter = (...flows: StatementFlow[]) => find(compose(...flows), "users");
const entry = (net: NetTable, name: string) => net.columns.find((item) => item.column === name)!;
const content = (net: NetTable, name: string) => entry(net, name).content;
const writers = (net: NetTable, name: string) =>
  entry(net, name).writers.map((writer) => writer.statement);
const values = (net: NetTable, row = 0) =>
  Object.fromEntries(net.added[row]!.assignments.map((item) => [item.column, item.value]));

test("each table starts as itself", () => {
  const net = compose();
  assert.deepEqual(
    net.map((item) => item.table),
    [users, log],
  );
  assert.deepEqual(find(net, "log"), {
    added: [],
    columns: [{ column: "line", content: column("line", log), writers: [] }],
    origin: log,
    rows: total,
    table: log,
  });
});

test("created, renamed and dropped tables", () => {
  const created = structure({
    _tag: "TableCreated",
    columns: [
      { column: "a", content: empty },
      { column: "b", content: opaque(ref("a", fresh)) },
    ],
    table: fresh,
  });
  const net = compose(
    created,
    structure({ _tag: "TableRenamed", from: users, to: { name: "people" } }),
    structure({ _tag: "TableDropped", table: log }),
  );
  const made = find(net, "__new_users");
  assert.equal(made.origin, undefined);
  assert.deepEqual(content(made, "a"), empty);
  // A read of a table the net flow does not know yet.
  assert.deepEqual(content(made, "b"), opaque());
  assert.deepEqual(writers(made, "a"), [0]);
  const people = find(net, "people");
  assert.deepEqual(people.origin, users);
  assert.deepEqual(content(people, "id"), column("id"));
  assert.deepEqual(writers(people, "id"), []);
  assert.equal(net.length, 2);
});

test("added, renamed and dropped columns, in carried and added rows", () => {
  const net = usersAfter(
    insert({ full_name: literal("a"), id: literal("1"), nick: empty }),
    structure({ _tag: "ColumnAdded", column: "tag", content: literal("t"), table: users }),
    structure({ _tag: "ColumnRenamed", from: "full_name", table: users, to: "name" }),
    structure({ _tag: "ColumnDropped", column: "nick", table: users }),
  );
  assert.deepEqual(
    net.columns.map((item) => item.column),
    ["id", "name", "tag"],
  );
  assert.deepEqual(content(net, "name"), column("full_name"));
  assert.deepEqual(writers(net, "name"), []);
  assert.deepEqual(content(net, "tag"), literal("t"));
  assert.deepEqual(writers(net, "tag"), [1]);
  assert.deepEqual(values(net), { id: literal("1"), name: literal("a"), tag: literal("t") });
});

test("converted, recomputed, materialized and dropped types", () => {
  const net = usersAfter(
    insert({ full_name: literal("A"), nick: literal("B") }),
    structure({
      _tag: "ColumnConverted",
      column: "full_name",
      table: users,
      value: lower(column("full_name")),
    }),
    structure({ _tag: "ColumnRecomputed", column: "nick", reads: ["full_name"], table: users }),
    structure(
      { _tag: "ColumnMaterialized", column: "id", table: users },
      { _tag: "TypeDropped", type: { name: "mood" } },
    ),
  );
  assert.deepEqual(content(net, "full_name"), lower(column("full_name")));
  assert.deepEqual(content(net, "nick"), opaque(ref("full_name")));
  assert.deepEqual(writers(net, "nick"), [2]);
  assert.deepEqual(writers(net, "id"), []);
  assert.deepEqual(values(net).full_name, lower(literal("A")));
  assert.deepEqual(values(net).nick, opaque());
});

test("conversions of one statement read the row before the statement", () => {
  const converted = (name: string, from: string): StructureStep => ({
    _tag: "ColumnConverted",
    column: name,
    table: users,
    value: column(from),
  });
  const net = usersAfter(structure(converted("full_name", "nick"), converted("nick", "full_name")));
  assert.deepEqual(content(net, "full_name"), column("nick"));
  assert.deepEqual(content(net, "nick"), column("full_name"));
});

test("an unmodeled structural statement blurs the tables it names", () => {
  const net = compose(structure({ _tag: "Opaque", tables: [users] }));
  const after = find(net, "users");
  assert.deepEqual(content(after, "id"), opaque(ref("id")));
  assert.deepEqual(writers(after, "id"), [0]);
  assert.deepEqual(after.rows, opaqueRows);
  assert.deepEqual(find(net, "log").rows, total);
  const every = compose(structure({ _tag: "Opaque", tables: "every table" }));
  assert.deepEqual(find(every, "log").rows, opaqueRows);
});

test("reads see the content before the statement, without versions", () => {
  const swapped = usersAfter(
    update({
      full_name: { _tag: "Column", ...ref("nick"), version: 0 },
      nick: column("full_name"),
    }),
  );
  assert.deepEqual(content(swapped, "full_name"), column("nick"));
  assert.deepEqual(content(swapped, "nick"), column("full_name"));
  const chained = usersAfter(
    update({ full_name: lower(column("full_name")) }),
    update({ nick: lower(column("full_name")) }),
    update({ id: opaque(ref("nick"), ref("full_name"), ref("x", { name: "elsewhere" })) }),
  );
  assert.deepEqual(content(chained, "nick"), lower(lower(column("full_name"))));
  assert.deepEqual(content(chained, "id"), opaque(ref("full_name")));
  assert.deepEqual(writers(chained, "full_name"), [0]);
  assert.deepEqual(writers(chained, "nick"), [1]);
  const unknown = usersAfter(update({ nick: column("x", { name: "elsewhere" }) }));
  assert.deepEqual(content(unknown, "nick"), opaque());
});

test("a filtered update is a case over the previous content", () => {
  const net = usersAfter(
    insert({ full_name: literal("A"), nick: empty }),
    update({ nick: column("full_name") }, filtered(isNull(column("nick")))),
  );
  assert.deepEqual(
    content(net, "nick"),
    when(isNull(column("nick")), column("full_name"), column("nick")),
  );
  assert.deepEqual(net.rows, total);
  assert.deepEqual(values(net).nick, when(isNull(empty), literal("A"), empty));
});

test("any other update is opaque over the value, the condition and the previous content", () => {
  const assignments = assigned({ nick: column("full_name") });
  for (const rows of [
    { shape: total, sources: [users, log] },
    { shape: total, sources: [log] },
    { shape: { _tag: "MayMultiply" } as const, sources: [users] },
    { shape: opaqueRows, sources: [users] },
  ]) {
    const net = usersAfter(data({ assignments, rows }));
    assert.deepEqual(content(net, "nick"), opaque(ref("full_name"), ref("nick")));
    assert.deepEqual(net.rows, total);
  }
  const joined = usersAfter(
    data({
      assignments,
      rows: { shape: filtered(isNull(column("id"))), sources: [users, log] },
    }),
  );
  assert.deepEqual(content(joined, "nick"), opaque(ref("full_name"), ref("id"), ref("nick")));
});

test("guards and reads change nothing", () => {
  const net = usersAfter(
    data({ guard: { kind: "integrity" }, sideWrites: "every table", write: "delete" }),
    data({ write: "none" }),
  );
  assert.deepEqual(net, usersAfter());
});

test("a SQLite-style rebuild carries the rows and the copy's contents", () => {
  const net = compose(
    structure({
      _tag: "TableCreated",
      columns: [
        { column: "id", content: empty },
        { column: "name", content: empty },
      ],
      table: fresh,
    }),
    insert({ id: column("id"), name: lower(column("full_name")) }, fresh, [users]),
    structure({ _tag: "TableDropped", table: users }),
    structure({ _tag: "TableRenamed", from: fresh, to: users }),
  );
  assert.equal(net.length, 2);
  const after = find(net, "users");
  assert.deepEqual(after.origin, users);
  assert.deepEqual(after.rows, total);
  assert.deepEqual(after.added, []);
  assert.deepEqual(content(after, "id"), column("id"));
  assert.deepEqual(content(after, "name"), lower(column("full_name")));
  assert.deepEqual(writers(after, "name"), [0, 1]);
});

test("a copy keeps the source's added rows and composes the row shapes", () => {
  const created = structure({
    _tag: "TableCreated",
    columns: [{ column: "name", content: empty }],
    table: fresh,
  });
  const net = find(
    compose(
      insert({ full_name: literal("A") }),
      remove(filtered(isNull(column("nick")))),
      created,
      insert({ name: lower(column("full_name")) }, fresh, [users], filtered(isNull(column("id")))),
    ),
    "__new_users",
  );
  assert.deepEqual(net.origin, users);
  assert.deepEqual(net.rows, filtered(and(not(isNull(column("nick"))), isNull(column("id")))));
  assert.equal(net.added[0]!.statement, 0);
  assert.deepEqual(values(net), { name: lower(literal("A")) });
});

test("other inserts are added rows over the starting columns", () => {
  const net = compose(
    update({ nick: lower(column("nick")) }),
    insert({ line: column("nick") }, log, [users]),
    insert({ id: literal("1") }),
    insert({ id: column("id") }, users, [users, log]),
  );
  const logged = find(net, "log");
  assert.deepEqual(logged.origin, log);
  assert.deepEqual(content(logged, "line"), column("line", log));
  assert.deepEqual(writers(logged, "line"), []);
  assert.deepEqual(logged.added, [
    {
      assignments: [{ column: "line", value: lower(column("nick")) }],
      rows: { shape: total, sources: [users] },
      statement: 1,
    },
  ]);
  assert.deepEqual(
    find(net, "users").added.map((row) => row.statement),
    [2, 3],
  );
});

test("an opaque insert into a table with rows is also a side write on it", () => {
  const upsert = insert({ id: literal("1") }, users, [], opaqueRows);
  const net = usersAfter(upsert);
  assert.deepEqual(net.rows, opaqueRows);
  assert.deepEqual(content(net, "id"), opaque(ref("id")));
  assert.deepEqual(writers(net, "id"), [0]);
  assert.deepEqual(values(net), { id: literal("1") });
  // An empty table has nothing to conflict with, and an opaque insert is no copy.
  const emptied = usersAfter(
    remove(total),
    insert({ id: column("line", log) }, users, [log], opaqueRows),
  );
  assert.equal(emptied.origin, undefined);
  assert.deepEqual(content(emptied, "id"), column("id"));
  assert.equal(emptied.added.length, 1);
});

test("deletes and truncate", () => {
  for (const flow of [remove(total), remove(total, "truncate")]) {
    const net = usersAfter(insert({ id: literal("1") }), flow);
    assert.equal(net.origin, undefined);
    assert.deepEqual(net.added, []);
  }
  const partial = usersAfter(insert({ id: literal("1") }), remove(filtered(isNull(column("id")))));
  assert.deepEqual(partial.origin, users);
  assert.deepEqual(partial.rows, filtered(not(isNull(column("id")))));
  assert.deepEqual(partial.added[0]!.rows.shape, filtered(not(isNull(literal("1")))));
  const unmodeled = usersAfter(insert({ id: literal("1") }), remove(opaqueRows));
  assert.deepEqual(unmodeled.rows, opaqueRows);
  assert.deepEqual(unmodeled.added[0]!.rows.shape, opaqueRows);
});

test("row shapes compose", () => {
  const first = isNull(column("id"));
  const second = isNull(column("nick"));
  assert.deepEqual(
    usersAfter(remove(filtered(first)), remove(filtered(second))).rows,
    filtered(and(not(first), not(second))),
  );
  assert.deepEqual(usersAfter(remove(filtered(first)), remove(opaqueRows)).rows, opaqueRows);
  assert.deepEqual(usersAfter(remove(opaqueRows), remove(filtered(first))).rows, opaqueRows);
});

test("side writes and writes with no known target blur whole tables", () => {
  const side = compose(data({ sideWrites: [log], write: "none" }));
  assert.deepEqual(content(find(side, "log"), "line"), opaque(ref("line", log)));
  assert.deepEqual(find(side, "log").rows, opaqueRows);
  assert.deepEqual(writers(find(side, "log"), "line"), [0]);
  assert.deepEqual(find(side, "users").rows, total);
  // The side write comes after the statement's own write.
  const own = usersAfter(
    data({ assignments: assigned({ nick: column("full_name") }), sideWrites: [users] }),
  );
  assert.deepEqual(content(own, "nick"), opaque(ref("full_name")));
  assert.deepEqual(writers(own, "nick"), [0]);
  const unknown: DataFlow = data({ write: "delete" });
  delete (unknown as { target?: TableIdentity }).target;
  for (const flow of [data({ sideWrites: "every table", write: "none" }), unknown]) {
    assert.deepEqual(
      compose(flow).map((item) => item.rows),
      [opaqueRows, opaqueRows],
    );
  }
});

test("column reuse and expand/fill/contract give the same net content", () => {
  const reuse = usersAfter(
    structure({ _tag: "ColumnRenamed", from: "full_name", table: users, to: "first_name" }),
    update({ first_name: lower(column("first_name")) }),
  );
  const expand = usersAfter(
    structure({ _tag: "ColumnAdded", column: "first_name", content: empty, table: users }),
    update({ first_name: lower(column("full_name")) }),
    structure({ _tag: "ColumnDropped", column: "full_name", table: users }),
  );
  assert.deepEqual(content(reuse, "first_name"), lower(column("full_name")));
  assert.deepEqual(content(reuse, "first_name"), content(expand, "first_name"));
});

const generatedFrom = (name: string, source: string): StatementFlow =>
  structure({
    _tag: "ColumnAdded",
    column: name,
    content: column(source),
    generated: { reads: [source] },
    table: users,
  });
const renamed = (from: string, to: string) =>
  structure({ _tag: "ColumnRenamed", from, table: users, to });
const materialized = (name: string) =>
  structure({ _tag: "ColumnMaterialized", column: name, table: users });
const dropped = (name: string) => structure({ _tag: "ColumnDropped", column: name, table: users });
const old = "__uncutsql_old_nick";
/** The tail copy of `nick` (ADR 0047 Decision 6), with `between` before the materialization. */
const tailCopy = (...between: StatementFlow[]) =>
  usersAfter(
    renamed("nick", old),
    generatedFrom("nick", old),
    ...between,
    materialized("nick"),
    dropped(old),
  );

test("a materialized copy of a renamed column composes to its identity", () => {
  const net = tailCopy();
  assert.deepEqual(content(net, "nick"), column("nick"));
  assert.deepEqual(writers(net, "nick"), [1]);
});

test("a write to what a generated column reads makes its content unknown", () => {
  const written = tailCopy(update({ [old]: literal("x") }));
  assert.deepEqual(content(written, "nick"), opaque());
  assert.deepEqual(writers(written, "nick"), [1, 2]);
  for (const flow of [
    insert({ [old]: literal("x") }),
    structure({ _tag: "ColumnConverted", column: old, table: users, value: lower(column(old)) }),
    structure({ _tag: "ColumnRecomputed", column: old, reads: [], table: users }),
    structure({ _tag: "Opaque", tables: [users] }),
  ]) {
    const net = tailCopy(flow);
    assert.equal(content(net, "nick")._tag, "Opaque");
    assert.deepEqual(writers(net, "nick"), [1, 2]);
  }
  // Once materialized it follows nothing.
  const later = usersAfter(
    generatedFrom("copy", "nick"),
    materialized("copy"),
    update({ nick: literal("x") }),
  );
  assert.deepEqual(content(later, "copy"), column("nick"));
});

test("a generated column never materialized follows renames and writes", () => {
  const net = usersAfter(
    generatedFrom("copy", "nick"),
    renamed("nick", "alias"),
    renamed("copy", "twin"),
    insert({ alias: literal("a") }),
    update({ full_name: literal("x") }),
  );
  assert.deepEqual(content(net, "twin"), opaque(ref("nick")));
  assert.deepEqual(writers(net, "twin"), [0, 3]);
  assert.deepEqual(values(net).twin, opaque());
  const rebuilt = compose(
    structure({
      _tag: "TableCreated",
      columns: [
        { column: "a", content: empty },
        { column: "g", content: opaque(), generated: { reads: ["a"] } },
      ],
      table: fresh,
    }),
    insert({ a: column("nick") }, fresh, [users]),
  );
  assert.deepEqual(content(find(rebuilt, fresh.name), "g"), opaque(ref("nick")));
});

test("valueReads leaves case conditions out", () => {
  const value = when(isNull(column("id")), lower(column("full_name")), {
    _tag: "Convert",
    failure: "error",
    from: "text",
    kind: "explicit",
    mayError: true,
    to: "integer",
    value: opaque(ref("nick")),
  });
  assert.deepEqual(
    valueReads(value).map((item) => item.column),
    ["full_name", "nick"],
  );
});

// Several flows of one statement (ADR 0054 Decision 2).

/** The net flow of one statement whose flows are `flows`. */
const together = (...flows: StatementFlow[]) => composeFlows({ flows, schema });
const logged = (values: Record<string, ValueExpression>, extra: Partial<DataFlow> = {}) =>
  data({
    assignments: assigned(values),
    rows: { shape: total, sources: [log] },
    target: log,
    ...extra,
  });

test("every flow of a statement reads the state before it", () => {
  const net = together(
    update({ nick: literal("new") }),
    insert({ line: column("nick") }, log, [users]),
  );
  assert.deepEqual(content(find(net, "users"), "nick"), literal("new"));
  assert.deepEqual(values(find(net, "log")), { line: column("nick") });
  // The same flows as two statements see the update.
  assert.deepEqual(
    values(
      find(
        compose(update({ nick: literal("new") }), insert({ line: column("nick") }, log, [users])),
        "log",
      ),
    ),
    { line: literal("new") },
  );
});

test("an update does not reach the rows another flow of its statement inserts", () => {
  const net = together(
    { ...insert({ line: literal("added") }, log), disjointGroup: 0 },
    logged({ line: literal("set") }, { disjointGroup: 0 }),
  );
  assert.deepEqual(content(find(net, "log"), "line"), literal("set"));
  assert.deepEqual(values(find(net, "log")), { line: literal("added") });
});

test("two writes of one table are unpredictable, unless the dialect keeps their rows apart", () => {
  const flows = [
    update({ nick: column("full_name") }, filtered(isNull(column("nick")))),
    update({ full_name: literal("x") }),
  ];
  const clashing = find(together(...flows), "users");
  assert.deepEqual(content(clashing, "nick"), opaque(ref("full_name"), ref("nick")));
  assert.deepEqual(content(clashing, "full_name"), opaque(ref("full_name")));

  const apart = find(together(...flows.map((flow) => ({ ...flow, disjointGroup: 1 }))), "users");
  assert.deepEqual(
    content(apart, "nick"),
    when(isNull(column("nick")), column("full_name"), column("nick")),
  );
  assert.deepEqual(content(apart, "full_name"), literal("x"));

  const other = together(flows[0]!, logged({ line: literal("x") }));
  assert.deepEqual(content(find(other, "users"), "nick"), content(apart, "nick"));
  assert.deepEqual(content(find(other, "log"), "line"), literal("x"));

  const { target: _target, ...nowhere } = logged({});
  const unknownTarget = together(flows[1]!, nowhere);
  assert.equal(content(find(unknownTarget, "users"), "full_name")._tag, "Opaque");
});

test("disjoint updates of one column keep each other's values", () => {
  const first = filtered(isNull(column("nick")));
  const second = filtered(not(isNull(column("nick"))));
  const net = together(
    { ...update({ nick: literal("a") }, first), disjointGroup: 0 },
    { ...update({ nick: column("nick") }, second), disjointGroup: 0 },
  );
  assert.deepEqual(
    content(find(net, "users"), "nick"),
    when(
      not(isNull(column("nick"))),
      column("nick"),
      when(isNull(column("nick")), literal("a"), column("nick")),
    ),
  );
});

test("a statement creates a table and inserts into it", () => {
  const copies = { name: "copies" };
  const net = together(
    structure({
      _tag: "TableCreated",
      columns: [{ column: "nick", content: empty }],
      table: copies,
    }),
    insert({ nick: column("nick") }, copies, [users]),
  );
  const made = find(net, "copies");
  assert.deepEqual(made.origin, users);
  assert.deepEqual(content(made, "nick"), column("nick"));
});

// Statement-local read versions (ADR 0065 Decision 3.5), on hand-written flows.

const refAt = (name: string, version: number, from: TableIdentity = users): VersionedColumnRef => ({
  ...ref(name, from),
  version,
});
const at = (name: string, version: number, from: TableIdentity = users): ValueExpression => ({
  _tag: "Column",
  ...refAt(name, version, from),
});
const opaqueAt = (...reads: VersionedColumnRef[]): ValueExpression => ({ _tag: "Opaque", reads });

test("a versioned swap reads the earlier assignment, the unversioned control reads the input", () => {
  const swapped = usersAfter(
    data({
      assignments: [
        { column: "full_name", value: at("nick", 0) },
        { column: "nick", value: at("full_name", 1) },
      ],
    }),
  );
  assert.deepEqual(content(swapped, "full_name"), column("nick"));
  assert.deepEqual(content(swapped, "nick"), column("nick"));
  const control = usersAfter(update({ full_name: column("nick"), nick: column("full_name") }));
  assert.deepEqual(content(control, "full_name"), column("nick"));
  assert.deepEqual(content(control, "nick"), column("full_name"));
});

test("an Opaque read resolves through the local history, never the input fallback", () => {
  const resolved = usersAfter(
    data({
      assignments: [
        { column: "id", value: opaqueAt(refAt("full_name", 0)) },
        { column: "nick", value: opaqueAt(refAt("id", 1)) },
      ],
    }),
  );
  // The input content of id reads id itself; only the local history reads full_name, so the
  // exact reads distinguish history resolution from an input fallback.
  assert.deepEqual(content(resolved, "id"), opaque(ref("full_name")));
  assert.deepEqual(content(resolved, "nick"), opaque(ref("full_name")));
});

test("a modeled-call chain composes through the local history", () => {
  const chain = usersAfter(
    data({
      assignments: [
        { column: "full_name", value: lower(at("full_name", 0)) },
        { column: "nick", value: lower(at("full_name", 1)) },
      ],
    }),
  );
  assert.deepEqual(content(chain, "full_name"), lower(column("full_name")));
  assert.deepEqual(content(chain, "nick"), lower(lower(column("full_name"))));
});

test("carried content and each added row keep independent histories", () => {
  const net = usersAfter(
    insert({ full_name: literal("A") }),
    insert({ full_name: literal("B") }),
    data({
      assignments: [
        { column: "full_name", value: lower(at("full_name", 0)) },
        { column: "nick", value: at("full_name", 1) },
      ],
    }),
  );
  assert.deepEqual(content(net, "full_name"), lower(column("full_name")));
  assert.deepEqual(content(net, "nick"), lower(column("full_name")));
  // Each added row resolves through its own history, never its neighbour's.
  assert.deepEqual(values(net, 0), { full_name: lower(literal("A")), nick: lower(literal("A")) });
  assert.deepEqual(values(net, 1), { full_name: lower(literal("B")), nick: lower(literal("B")) });
});

test("a positive version never carries into a later statement", () => {
  const stale = usersAfter(
    update({ full_name: lower(column("full_name")) }),
    data({ assignments: [{ column: "nick", value: at("full_name", 1) }] }),
  );
  assert.deepEqual(content(stale, "nick"), opaque());
  const input = usersAfter(
    update({ full_name: lower(column("full_name")) }),
    update({ nick: column("full_name") }),
  );
  assert.deepEqual(content(input, "nick"), lower(column("full_name")));
});

test("malformed, future, cross-table and non-update positive reads are unknown", () => {
  for (const version of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    const net = usersAfter(
      update({ full_name: lower(column("full_name")) }),
      data({ assignments: [{ column: "nick", value: at("full_name", version) }] }),
    );
    assert.deepEqual(content(net, "nick"), opaque(), `version ${version}`);
  }
  const future = usersAfter(
    data({
      assignments: [
        { column: "full_name", value: lower(column("full_name")) },
        { column: "nick", value: at("full_name", 2) },
      ],
    }),
  );
  assert.deepEqual(content(future, "nick"), opaque());
  const crossTable = usersAfter(
    data({
      assignments: [
        { column: "full_name", value: lower(column("full_name")) },
        { column: "nick", value: at("full_name", 1, log) },
      ],
    }),
  );
  assert.deepEqual(content(crossTable, "nick"), opaque());
  const inserted = usersAfter(
    data({
      assignments: [{ column: "nick", value: at("full_name", 1) }],
      rows: { shape: total, sources: [] },
      write: "insert",
    }),
  );
  assert.deepEqual(values(inserted).nick, opaque());
});

test("backedUpdateOf accepts only the single eligible update of a group", () => {
  const flow = data({
    assignments: [
      { column: "full_name", value: lower(column("full_name")) },
      { column: "nick", value: at("full_name", 1) },
    ],
  });
  assert.equal(backedUpdateOf([flow]), flow);
  // Guard, read-only and empty-structure flows of the statement do not disqualify it.
  assert.equal(
    backedUpdateOf([flow, data({ guard: { kind: "integrity" }, write: "delete" })]),
    flow,
  );
  assert.equal(backedUpdateOf([flow, data({ write: "none" })]), flow);
  assert.equal(backedUpdateOf([flow, structure()]), flow);
  // Each other predicate fails independently.
  assert.equal(backedUpdateOf([flow, logged({ line: literal("x") })]), undefined);
  assert.equal(
    backedUpdateOf([
      flow,
      structure({ _tag: "ColumnAdded", column: "tag", content: literal("t"), table: users }),
    ]),
    undefined,
  );
  assert.equal(backedUpdateOf([{ ...flow, write: "insert" }]), undefined);
  const { target: _target, ...nowhere } = flow;
  assert.equal(backedUpdateOf([nowhere]), undefined);
  assert.equal(
    backedUpdateOf([
      { ...flow, rows: { shape: filtered(isNull(column("id"))), sources: [users] } },
    ]),
    undefined,
  );
  assert.equal(
    backedUpdateOf([{ ...flow, rows: { shape: total, sources: [users, log] } }]),
    undefined,
  );
  assert.equal(backedUpdateOf([{ ...flow, rows: { shape: total, sources: [log] } }]), undefined);
  assert.equal(
    backedUpdateOf([
      {
        ...flow,
        assignments: [
          { column: "nick", value: literal("a") },
          { column: "nick", value: at("nick", 1) },
        ],
      },
    ]),
    undefined,
  );
});

test("a second content writer or content-bearing step disqualifies backing, guards do not", () => {
  const versioned = (extra: StatementFlow) =>
    content(
      find(
        together(
          data({
            assignments: [
              { column: "full_name", value: lower(column("full_name")) },
              { column: "nick", value: at("full_name", 1) },
            ],
          }),
          extra,
        ),
        "users",
      ),
      "nick",
    );
  assert.deepEqual(versioned(logged({ line: literal("x") })), opaque());
  assert.deepEqual(
    versioned(
      structure({ _tag: "ColumnAdded", column: "tag", content: literal("t"), table: users }),
    ),
    opaque(),
  );
  // A guard flow writes its own scratch table, so it neither collides nor disqualifies.
  assert.deepEqual(
    versioned(
      data({
        guard: { kind: "integrity" },
        rows: { shape: total, sources: [log] },
        target: log,
        write: "delete",
      }),
    ),
    lower(column("full_name")),
  );
  assert.deepEqual(versioned(data({ write: "none" })), lower(column("full_name")));
  assert.deepEqual(versioned(structure()), lower(column("full_name")));
});

test("colliding flows keep their versions through the transformation but gain no backing", () => {
  const flows = [
    // A prior statement gives nick a literal content, so the unbacked read below must resolve to
    // exactly empty reads rather than to anything the input or the held content reads.
    data({ assignments: [{ column: "nick", value: literal("N") }] }),
    { ...data({ assignments: [{ column: "nick", value: at("full_name", 1) }] }), statement: 1 },
    { ...data({ assignments: [{ column: "id", value: literal("1") }] }), statement: 1 },
  ];
  const transformed = statementGroups(flows)[1]![0] as DataFlow;
  assert.deepEqual(transformed.assignments[0]!.value, {
    _tag: "Opaque",
    reads: [{ column: "full_name", table: users, version: 1 }],
  });
  const net = find(together(...flows), "users");
  // Unbacked after the collision: the positive read resolves to the canonical unknown with
  // exactly empty reads, never to the input content of full_name.
  assert.deepEqual(content(net, "nick"), opaque());
});

test("disjoint flows of one statement share no history across flows", () => {
  const net = find(
    together(
      data({
        assignments: [{ column: "full_name", value: lower(column("full_name")) }],
        disjointGroup: 0,
      }),
      data({
        assignments: [{ column: "nick", value: at("full_name", 1) }],
        disjointGroup: 0,
      }),
    ),
    "users",
  );
  assert.deepEqual(content(net, "nick"), opaque());
});

test("a filtered flow gains no backing, no post-filter history and no CASE simplification", () => {
  const net = usersAfter(
    insert({ full_name: literal("A"), id: literal("1"), nick: literal("N") }),
    data({
      assignments: [
        { column: "full_name", value: lower(column("full_name")) },
        { column: "nick", value: at("full_name", 1) },
      ],
      rows: { shape: filtered(isNull(column("id"))), sources: [users] },
    }),
  );
  assert.deepEqual(content(net, "nick"), when(isNull(column("id")), opaque(), column("nick")));
  assert.deepEqual(values(net).nick, when(isNull(literal("1")), opaque(), literal("N")));
});

test("a positive or malformed version in the top-level condition makes the shape exactly Opaque", () => {
  for (const version of [1, -1]) {
    const removed = usersAfter(
      insert({ id: literal("1") }),
      data({
        rows: { shape: filtered(isNull(at("id", version))), sources: [users] },
        write: "delete",
      }),
    );
    assert.deepEqual(removed.rows, { _tag: "Opaque" }, `delete at version ${version}`);
    assert.deepEqual(removed.added[0]!.rows.shape, { _tag: "Opaque" });
    const inserted = compose(
      data({
        assignments: [{ column: "line", value: column("full_name") }],
        rows: { shape: filtered(isNull(at("id", version))), sources: [users] },
        target: log,
        write: "insert",
      }),
    );
    assert.deepEqual(find(inserted, "log").added[0]!.rows.shape, { _tag: "Opaque" });
  }
});

test("no read version survives into the net output, explicit 0 included", () => {
  const net = usersAfter(
    data({
      assignments: [
        { column: "full_name", value: lower(at("full_name", 0)) },
        { column: "nick", value: at("full_name", 1) },
        { column: "id", value: opaqueAt(refAt("nick", 0), refAt("full_name", 1)) },
      ],
    }),
  );
  assert.equal(JSON.stringify(net).includes("version"), false);
  assert.deepEqual(content(net, "id"), opaque(ref("nick"), ref("full_name")));
});

test("backedUpdateOf rejects every additional side-writing flow through statementGroups", () => {
  const flow = data({
    assignments: [
      { column: "full_name", value: lower(column("full_name")) },
      { column: "nick", value: at("full_name", 1) },
    ],
  });
  // A read-only flow that side-writes is a content writer, same table or every table alike.
  const sideWriteCases: DataFlow["sideWrites"][] = [[users], [log], "every table"];
  for (const sideWrites of sideWriteCases) {
    const [group] = statementGroups([flow, data({ sideWrites, write: "none" })]);
    assert.equal(backedUpdateOf(group ?? []), undefined, JSON.stringify(sideWrites));
  }
  // A genuinely read-only flow with no side writes keeps the backing.
  const [control] = statementGroups([flow, data({ sideWrites: [], write: "none" })]);
  assert.equal(backedUpdateOf(control ?? []), flow);
  // A side-writing flow disqualifies regardless of guard; a guard flow without side writes does not.
  const [guarded] = statementGroups([
    flow,
    data({ guard: { kind: "integrity" }, sideWrites: [users], write: "none" }),
  ]);
  assert.equal(backedUpdateOf(guarded ?? []), undefined);
  const [guardControl] = statementGroups([
    flow,
    data({ guard: { kind: "integrity" }, write: "none" }),
  ]);
  assert.equal(backedUpdateOf(guardControl ?? []), flow);
});

test("a versioned top-level condition makes an update's shape exactly Opaque and keeps every condition read", () => {
  for (const version of [1, -1]) {
    // A mixed condition: one versioned conjunct, one unversioned.
    const updated = usersAfter(
      insert({ full_name: literal("A"), id: literal("1") }),
      data({
        assignments: [{ column: "nick", value: column("id") }],
        rows: {
          shape: filtered(and(isNull(at("id", version)), isNull(column("full_name")))),
          sources: [users],
        },
      }),
    );
    assert.deepEqual(updated.rows, { _tag: "Opaque" }, `update rows at version ${version}`);
    assert.deepEqual(
      updated.added[0]!.rows.shape,
      { _tag: "Opaque" },
      `added rows at version ${version}`,
    );
    // The unversioned conjunct's read survives, resolved through the versioned reader and erased.
    assert.deepEqual(
      content(updated, "nick"),
      opaque(ref("id"), ref("full_name"), ref("nick")),
      `update content at version ${version}`,
    );
  }
  // Controls: an input-only condition, absent and explicit 0 alike, keeps the CASE nesting.
  for (const condition of [
    and(isNull(column("id")), isNull(column("full_name"))),
    and(isNull(at("id", 0)), isNull(column("full_name"))),
  ]) {
    const updated = usersAfter(
      insert({ full_name: literal("A"), id: literal("1") }),
      data({
        assignments: [{ column: "nick", value: column("id") }],
        rows: { shape: filtered(condition), sources: [users] },
      }),
    );
    assert.deepEqual(updated.rows, total);
    assert.deepEqual(
      content(updated, "nick"),
      when(and(isNull(column("id")), isNull(column("full_name"))), column("id"), column("nick")),
    );
  }
});

test("backedUpdateOf rejects a candidate with any side writes of its own", () => {
  const candidate = (sideWrites: DataFlow["sideWrites"]) =>
    data({
      assignments: [
        { column: "full_name", value: lower(column("full_name")) },
        { column: "nick", value: at("full_name", 1) },
      ],
      sideWrites,
    });
  // Own target, other table and every table alike disqualify the candidate, through statementGroups.
  const cases: DataFlow["sideWrites"][] = [[users], [log], "every table"];
  for (const sideWrites of cases) {
    const [group] = statementGroups([candidate(sideWrites)]);
    assert.equal(backedUpdateOf(group ?? []), undefined, JSON.stringify(sideWrites));
  }
  // Empty side writes keep the backing.
  const control = candidate([]);
  const [group] = statementGroups([control]);
  assert.equal(backedUpdateOf(group ?? []), control);
});

test("a candidate with other-table side writes composes its positive reads as unknown", () => {
  const net = compose(
    data({
      assignments: [
        { column: "full_name", value: lower(column("full_name")) },
        { column: "nick", value: at("full_name", 1) },
      ],
      sideWrites: [log],
    }),
  );
  // The side write blurs log only: users keeps its modeled content, but the positive read is
  // unbacked without the candidate's empty side writes, so it resolves to the canonical unknown.
  assert.deepEqual(content(find(net, "users"), "full_name"), lower(column("full_name")));
  assert.deepEqual(content(find(net, "users"), "nick"), opaque());
  assert.deepEqual(content(find(net, "log"), "line"), opaque(ref("line", log)));
});
