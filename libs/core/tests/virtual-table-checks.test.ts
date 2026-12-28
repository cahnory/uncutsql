// Loss checks and flow classification over virtual tables (ADR 0077 Decision 10), on hand-written
// flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkDataFlows, classifyFlows } from "../src/index.ts";
import type {
  DatabaseSchema,
  DatabaseVirtualTable,
  DataFlow,
  MigrationDecision,
  StatementFlow,
  StructureStep,
  TableIdentity,
  TypeChangeSupport,
  ValueExpression,
} from "../src/index.ts";

const docs = { name: "docs" };
const temporary = { name: "__uncutsql_virtual" };
const other = { name: "other" };

const virtual = (name: string, columns?: readonly string[]): DatabaseVirtualTable => ({
  ...(columns ? { columns: columns.map((column) => ({ key: column, name: column })) } : {}),
  definition: {},
  identity: { name },
  module: "m",
  name,
});
const table = {
  columns: [{ constraints: [], dataType: "text", key: "a", name: "a" }],
  constraints: [],
  identity: other,
  name: "other",
  options: {},
};
const schema = (...virtualTables: DatabaseVirtualTable[]): DatabaseSchema => ({
  tables: [table],
  virtualTables,
});

const known = schema(virtual("docs", ["a", "b"]));
const unknown = schema(virtual("docs"));
const empty = schema();

const read = (column: string, from: TableIdentity = docs): ValueExpression => ({
  _tag: "Column",
  column,
  table: from,
});
const data = (
  statement: number,
  target: TableIdentity | undefined,
  assignments: DataFlow["assignments"],
  extra: Partial<DataFlow> = {},
): DataFlow => ({
  _tag: "DataFlow",
  assignments,
  mayAbort: false,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: assignments.length ? [docs] : [] },
  sideWrites: [],
  statement,
  ...(target ? { target } : {}),
  write: assignments.length ? "insert" : "none",
  ...extra,
});
const structure = (statement: number, step: StructureStep): StatementFlow => ({
  _tag: "StructureFlow",
  statement,
  steps: [step],
});
const create = (statement: number, name: TableIdentity, columns = ["a", "b"]) =>
  structure(statement, {
    _tag: "TableCreated",
    columns: columns.map((column) => ({ column, content: { _tag: "Null" } })),
    table: name,
  });
const drop = (statement: number) => structure(statement, { _tag: "TableDropped", table: docs });

const fill = (target: TableIdentity, columns = ["a", "b"], statement = 1) =>
  data(
    statement,
    target,
    columns.map((column) => ({ column, value: read(column) })),
  );
/** Creates a temporary table, copies the rows and renames it over the old one. */
const copy = [
  create(0, temporary),
  fill(temporary, ["rowid", "a", "b"]),
  drop(2),
  structure(3, { _tag: "TableRenamed", from: temporary, to: docs }),
];
const rebuild = [drop(0), create(1, docs), data(2, docs, [])];

const answers = (action: string | undefined) =>
  action === undefined ? [] : [{ resolution: { action }, table: docs }];
const refusals = (
  action: string | undefined,
  flows: readonly StatementFlow[],
  before = known,
  after = empty,
  typeChange?: TypeChangeSupport,
) =>
  checkDataFlows({
    after,
    answers: answers(action),
    flows,
    schema: before,
    typeChange,
  }).refusals.map((item) => item.code);
const uncarried = ["UncarriedTable"];

test("dropping a virtual table needs an answer that accepts the loss, or a guard", () => {
  for (const action of ["drop", "drop_if_empty", "rename"]) {
    assert.deepEqual(refusals(action, [drop(0)]), [], action);
    assert.deepEqual(refusals(action, [drop(0)], unknown), [], action);
  }
  assert.deepEqual(refusals(undefined, [drop(0)]), uncarried);
  assert.deepEqual(refusals(undefined, [drop(0)], unknown), uncarried);
  const guard = data(0, undefined, [], { guard: { kind: "drop", table: docs } });
  for (const before of [known, unknown]) {
    assert.deepEqual(refusals(undefined, [guard, drop(1)], before), []);
  }
});

test("a table that offers no answer needs nothing", () => {
  const typeChange = {
    classify: () => undefined,
    virtualTables: { answers: () => [], recreated: () => [], renames: () => false },
  } as unknown as TypeChangeSupport;
  assert.deepEqual(refusals(undefined, [drop(0)], known, empty, typeChange), []);
  assert.deepEqual(refusals(undefined, [drop(0), create(1, docs)], known, known, typeChange), []);
});

test("migrate passes when the fill reads every column", () => {
  const filled = [fill(other, ["a"], 0), fill(other, ["b"], 1), drop(2)];
  assert.deepEqual(refusals("migrate", filled), []);
  assert.deepEqual(refusals("migrate", [drop(0)]), uncarried);
  assert.deepEqual(refusals("migrate", [fill(other, ["a"], 0), drop(1)]), uncarried);
});

test("an unknown module is migrated by a surviving write that reads it", () => {
  const reading = fill(other, ["a"], 0);
  assert.deepEqual(refusals("migrate", [reading, drop(1)], unknown), []);
  assert.deepEqual(refusals("migrate", [drop(0)], unknown), uncarried);
  // A write into the dropped table itself does not survive.
  const own = data(0, docs, [{ column: "a", value: read("a") }], { write: "update" });
  assert.deepEqual(refusals("migrate", [own, drop(1)], unknown), uncarried);
});

test("copy needs the copy statement", () => {
  assert.deepEqual(refusals("copy", copy, known, known), []);
  const [created, , dropped, renamed] = copy;
  assert.deepEqual(refusals("copy", [created!, dropped!, renamed!], known, known), uncarried);
  assert.deepEqual(refusals("copy", [drop(0), create(1, docs)], known, known), uncarried);
  // A column the copy leaves out does not reach the new table.
  const partial = [created!, fill(temporary, ["a"]), dropped!, renamed!];
  assert.deepEqual(refusals("copy", partial, known, known), uncarried);
});

test("rebuild needs the command after the table is created again", () => {
  assert.deepEqual(refusals("rebuild", rebuild, known, known), []);
  assert.deepEqual(refusals("rebuild", rebuild.slice(0, 2), known, known), uncarried);
  const early = [data(0, docs, []), drop(1), create(2, docs)];
  assert.deepEqual(refusals("rebuild", early, known, known), uncarried);
});

const classes = (action: string | undefined, flows: readonly StatementFlow[]) =>
  classifyFlows({
    after: known,
    before: known,
    decisions: answers(action) as unknown as MigrationDecision[],
    flows,
  }).map((item) => item.class);

test("a copy and a rebuild command are plumbing only under their answer", () => {
  assert.deepEqual(classes("copy", copy), ["plumbing"]);
  assert.deepEqual(classes("drop", copy), ["authored"]);
  assert.deepEqual(classes(undefined, copy), ["authored"]);
  assert.deepEqual(classes("rebuild", rebuild), ["plumbing"]);
  assert.deepEqual(classes("drop", rebuild), ["authored"]);
  // A kept table is not copied: writing it stays the author's.
  const self = data(0, docs, [{ column: "a", value: read("a") }], { write: "update" });
  assert.deepEqual(classes(undefined, [self]), ["authored"]);
});

test("a kept virtual table expects its own content, and writes to it are never harmless", () => {
  const update = data(0, docs, [{ column: "a", value: { _tag: "Literal", value: "x" } }], {
    write: "update",
  });
  const found = checkDataFlows({
    after: known,
    answers: [],
    flows: [update],
    schema: known,
  });
  assert.deepEqual(
    found.risks.map((item) => item.text),
    ["changes `docs.a`, which the schema change keeps as `docs.a`"],
  );
  assert.deepEqual(found.harmlessWrites, [{ columns: [], statement: 0 }]);
});
