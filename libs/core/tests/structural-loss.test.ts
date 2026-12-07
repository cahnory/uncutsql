// The interim structural loss check (ADR 0047 Decision 5), on hand-written flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkStructuralLoss } from "../src/index.ts";
import type {
  DatabaseSchema,
  DataFlow,
  LossAnswer,
  StatementFlow,
  StructureStep,
  ValueExpression,
} from "../src/index.ts";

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
  tables: [table("users", ["first", "id", "full"])],
} as unknown as DatabaseSchema;

const users = { name: "users" };

const column = (name: string, from = users): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: from,
});
const literal: ValueExpression = { _tag: "Literal", value: "x" };

const data = (values: readonly ValueExpression[], extra: Partial<DataFlow> = {}): DataFlow => ({
  _tag: "DataFlow",
  assignments: values.map((value, index) => ({ column: `target${index}`, value })),
  mayAbort: false,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [users] },
  sideWrites: [],
  statement: 0,
  target: users,
  write: "update",
  ...extra,
});
const structure = (...steps: StructureStep[]): StatementFlow => ({
  _tag: "StructureFlow",
  statement: 0,
  steps,
});
const drop = (name: string, from = users): StructureStep => ({
  _tag: "ColumnDropped",
  column: name,
  table: from,
});
const dropTable: StructureStep = { _tag: "TableDropped", table: users };

/** The findings of a file whose statements are `flows`, numbered in order. */
const check = (
  flows: readonly StatementFlow[],
  answers: readonly LossAnswer[] = [],
  before: readonly StatementFlow[] = [],
) =>
  checkStructuralLoss({
    answers,
    before,
    flows: flows.map((flow, statement) => ({ ...flow, statement })),
    schema,
  });
const codes = (...args: Parameters<typeof check>) => check(...args).map((item) => item.code);

const answer = (resolution: LossAnswer["resolution"], name?: string, from = users): LossAnswer => ({
  ...(name === undefined ? {} : { column: name }),
  resolution,
  table: from,
});

test("an empty fill is refused at the destructive statement", () => {
  const [finding, ...others] = check(
    [structure(), structure(drop("full"))],
    [answer({ action: "migrate" }, "full")],
  );
  assert.deepEqual(others, []);
  assert.equal(finding!.statement, 1);
  assert.equal(
    finding!.message,
    "drops users.full (answered migrate), but no earlier statement assigns a value read from it: write the fill, or answer drop",
  );
  assert.match(check([structure(drop("full"))])[0]!.message, /\(no answer\)/);
});

test("a read outside an assigned value does not count", () => {
  const filtered = data([literal], {
    reads: [{ column: "full", table: users }],
    rows: {
      shape: {
        _tag: "Filtered",
        condition: { _tag: "IsNull", negated: true, value: column("full") },
      },
      sources: [users],
    },
  });
  assert.deepEqual(codes([filtered, structure(drop("full"))]), ["UncarriedColumn"]);
});

test("an assignment reading the column passes, only when it comes first", () => {
  assert.deepEqual(codes([data([column("full")]), structure(drop("full"))]), []);
  const opaque: ValueExpression = { _tag: "Opaque", reads: [{ column: "full", table: users }] };
  assert.deepEqual(codes([data([opaque]), structure(drop("full"))]), []);
  assert.deepEqual(codes([structure(drop("full")), data([column("full")])]), ["UncarriedColumn"]);
});

test("accept loss, guard and rename answers pass; others do not", () => {
  const accepted: LossAnswer["resolution"][] = [
    { action: "drop" },
    { action: "drop_if_empty" },
    { action: "accept_loss" },
    { action: "guard" },
    { action: "accept_failure" },
    { action: "rename", target: "other" },
    { fallback: { literal: "x" } },
  ];
  for (const resolution of accepted) {
    assert.deepEqual(codes([structure(drop("full"))], [answer(resolution, "full")]), []);
  }
  for (const action of ["pending", "migrate", "unknown"]) {
    assert.deepEqual(codes([structure(drop("full"))], [answer({ action }, "full")]), [
      "UncarriedColumn",
    ]);
  }
});

test("an earlier guard flow covers its column or table", () => {
  const guard = (name?: string) =>
    data([], {
      guard: { ...(name === undefined ? {} : { column: name }), kind: "drop", table: users },
    });
  assert.deepEqual(codes([guard("full"), structure(drop("full"))]), []);
  assert.deepEqual(codes([guard(), structure(drop("full")), structure(dropTable)]), []);
  assert.deepEqual(
    codes([data([column("full")], { guard: { kind: "integrity" } }), structure(drop("full"))]),
    ["UncarriedColumn"],
  );
});

test("renames, temporary ones included, are followed back to the starting column", () => {
  const rename = structure({
    _tag: "ColumnRenamed",
    from: "full",
    table: users,
    to: "__uncutsql_old_full",
  });
  const add = structure({
    _tag: "ColumnAdded",
    column: "full",
    content: { _tag: "Null" },
    table: users,
  });
  const flows = [rename, add, structure(drop("__uncutsql_old_full"))];
  assert.match(check(flows)[0]!.message, /^drops users\.full /);
  assert.deepEqual(
    codes([rename, add, data([column("__uncutsql_old_full")]), flows[2]!, structure(drop("full"))]),
    [],
  );
  // The new column of the same name is not the old data.
  assert.deepEqual(codes([rename, add, data([column("full")]), flows[2]!]), ["UncarriedColumn"]);
});

test("a dropped table passes only when each of its columns does", () => {
  const some = data([column("first"), column("id")]);
  assert.match(check([some, structure(dropTable)])[0]!.message, /read from users\.full:/);
  assert.deepEqual(codes([some, data([column("full")]), structure(dropTable)]), []);
  assert.deepEqual(codes([some, structure(dropTable)], [answer({ action: "drop" }, "full")]), []);
  assert.deepEqual(codes([structure(dropTable)], [answer({ action: "drop" })]), []);
});

/** `full` is generated by the files before the checked one. */
const generatedBefore = [
  structure({
    _tag: "TableCreated",
    columns: [
      { column: "first", content: { _tag: "Null" } },
      { column: "id", content: { _tag: "Null" } },
      { column: "full", content: { _tag: "Null" }, generated: { reads: ["first"] } },
    ],
    table: users,
  }),
];

test("a generated column needs no answer or read: with its table, rebuilt, dropped by hand", () => {
  const copy = data([column("first"), column("id")]);
  assert.deepEqual(codes([copy, structure(dropTable)], [], generatedBefore), []);
  const temporary = { name: "__uncutsql_rebuild" };
  const rebuild = [
    structure({
      _tag: "TableCreated",
      columns: [{ column: "full", content: { _tag: "Null" } }],
      table: temporary,
    }),
    copy,
    structure(dropTable),
    structure({ _tag: "TableRenamed", from: temporary, to: users }),
  ];
  assert.deepEqual(codes(rebuild, [], generatedBefore), []);
  assert.deepEqual(codes([structure(drop("full"))], [], generatedBefore), []);
  const renamed = structure({ _tag: "ColumnRenamed", from: "full", table: users, to: "label" });
  assert.deepEqual(codes([renamed, copy, structure(dropTable)], [], generatedBefore), []);
  // Once materialized it holds its own data.
  const materialized = structure({ _tag: "ColumnMaterialized", column: "full", table: users });
  assert.deepEqual(codes([materialized, structure(drop("full"))], [], generatedBefore), [
    "UncarriedColumn",
  ]);
});

test("only a conversion that can change values is destructive", () => {
  const converted = (
    value: ValueExpression,
    classification?: "lossless" | "may_lose",
  ): StatementFlow =>
    structure({
      _tag: "ColumnConverted",
      column: "full",
      table: users,
      value,
      ...(classification === undefined ? {} : { classification }),
    });
  // A collation change keeps the column's own values.
  assert.deepEqual(codes([converted(column("full"))]), []);
  assert.deepEqual(codes([converted(literal, "lossless")]), []);
  assert.deepEqual(codes([converted(literal, "may_lose")]), ["UncarriedConversion"]);
  assert.deepEqual(codes([converted(literal)]), ["UncarriedConversion"]);
});

test("steps on objects the file created are not checked", () => {
  const added = structure({
    _tag: "ColumnAdded",
    column: "scratch",
    content: { _tag: "Null" },
    table: users,
  });
  assert.deepEqual(codes([added, structure(drop("scratch"))]), []);
});

test("an unmodeled structural statement is refused", () => {
  const [finding] = check([structure(), structure({ _tag: "Opaque", tables: "every table" })]);
  assert.equal(finding!.code, "UnmodeledStructure");
  assert.equal(finding!.statement, 1);
});

test("down is checked against the post-up schema and the generated columns of up", () => {
  // Up added a generated column and a data column; down drops both.
  const before = [
    structure(
      {
        _tag: "ColumnAdded",
        column: "id",
        content: { _tag: "Null" },
        generated: { reads: ["first"] },
        table: users,
      },
      { _tag: "ColumnAdded", column: "full", content: { _tag: "Null" }, table: users },
    ),
  ];
  assert.deepEqual(
    check([structure(drop("id")), structure(drop("full"))], [], before).map((item) => item.column),
    ["full"],
  );
});

test("without data flows every migrate answer is refused", () => {
  const findings = checkStructuralLoss({
    answers: [answer({ action: "migrate" }, "full"), answer({ action: "drop" }, "id")],
    flows: undefined,
    schema,
  });
  assert.deepEqual(
    findings.map((item) => item.code),
    ["StructuralLossUnchecked"],
  );
});
