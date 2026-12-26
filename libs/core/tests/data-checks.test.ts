// The checks on the net flow (ADR 0048 Decision 7), on hand-written flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkDataFlows, invertRenameDecisions } from "../src/index.ts";
import type {
  Condition,
  DatabaseSchema,
  DataChecksInput,
  DataFlow,
  FitGuardAnswer,
  FitGuardRequest,
  LossAnswer,
  MigrationDecision,
  RowShape,
  SchemaValue,
  StatementFlow,
  StructureStep,
  TableIdentity,
  TypeChangeSupport,
  ValueExpression,
} from "../src/index.ts";

const table = (
  name: string,
  columns: readonly string[],
  types: Readonly<Record<string, unknown>> = {},
) => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: types[column] ?? "text",
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const database = (...tables: ReturnType<typeof table>[]) =>
  ({ tables }) as unknown as DatabaseSchema;

const users = { name: "users" };
const archive = { name: "archive" };
const temporary = { name: "__uncutsql_rebuild" };
/** The ported cases fill another table, so that dropping `users` keeps what was carried. */
const archived = table("archive", ["target0", "target1"]);
const schema = database(table("users", ["first", "id", "full"]), archived);
const keeping = (...columns: string[]) => database(table("users", columns), archived);
const withoutFull = keeping("first", "id");
const withoutUsers = database(archived);
const intFull = database(table("users", ["first", "id", "full"], { full: "int" }), archived);

const column = (name: string, from: TableIdentity = users): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: from,
});
const literal: ValueExpression = { _tag: "Literal", value: "x" };
const empty: ValueExpression = { _tag: "Null" };
const total: RowShape = { _tag: "Total" };
const whereFull: RowShape = {
  _tag: "Filtered",
  condition: { _tag: "IsNull", negated: true, value: column("full") },
};

const data = (values: readonly ValueExpression[], extra: Partial<DataFlow> = {}): DataFlow => ({
  _tag: "DataFlow",
  assignments: values.map((value, index) => ({ column: `target${index}`, value })),
  mayAbort: false,
  reads: [],
  rows: { shape: total, sources: [users] },
  sideWrites: [],
  statement: 0,
  target: archive,
  write: "update",
  ...extra,
});
const update = (name: string, value: ValueExpression, shape: RowShape = total) =>
  data([], {
    assignments: [{ column: name, value }],
    rows: { shape, sources: [users] },
    target: users,
  });
const structure = (...steps: StructureStep[]): StatementFlow => ({
  _tag: "StructureFlow",
  statement: 0,
  steps,
});
const drop = (name: string): StructureStep => ({
  _tag: "ColumnDropped",
  column: name,
  table: users,
});
const add = (name: string): StatementFlow =>
  structure({ _tag: "ColumnAdded", column: name, content: empty, table: users });
const rename = (from: string, to: string): StatementFlow =>
  structure({ _tag: "ColumnRenamed", from, table: users, to });
const dropTable: StructureStep = { _tag: "TableDropped", table: users };

/** A rebuild of `into`'s name: create, copy `columns` from `users`, drop, rename. */
const create = (columns: readonly string[], into = temporary): StatementFlow =>
  structure({
    _tag: "TableCreated",
    columns: columns.map((name) => ({ column: name, content: empty })),
    table: into,
  });
const copy = (columns: readonly string[], shape: RowShape = total, into = temporary) =>
  data([], {
    assignments: columns.map((name) => ({ column: name, value: column(name) })),
    rows: { shape, sources: [users] },
    target: into,
    write: "insert",
  });
const swap = [
  structure(dropTable),
  structure({ _tag: "TableRenamed", from: temporary, to: users }),
];
const all = ["first", "id", "full"];

type Extra = Partial<
  Pick<DataChecksInput, "after" | "before" | "fitGuard" | "schema" | "typeChange">
>;
/** The checks of a file whose statements are `flows`, numbered in order. */
const run = (
  flows: readonly StatementFlow[],
  answers: DataChecksInput["answers"] = [],
  extra: Extra = {},
) =>
  checkDataFlows({
    after: withoutFull,
    answers,
    flows: flows.map((flow, statement) => ({ ...flow, statement })),
    schema,
    ...extra,
  });
const check = (...args: Parameters<typeof run>) => {
  const { refusals, risks } = run(...args);
  return { refusals, risks };
};
const codes = (...args: Parameters<typeof check>) =>
  check(...args).refusals.map((item) => item.code);
const found = (...args: Parameters<typeof check>) =>
  check(...args).refusals.map((item) => [item.code, item.statement, item.column]);
const risks = (...args: Parameters<typeof check>) =>
  check(...args).risks.map((item) => [item.statement, item.text]);

const answer = (resolution: LossAnswer["resolution"], name?: string): LossAnswer => ({
  ...(name === undefined ? {} : { column: name }),
  resolution,
  table: users,
});
const migrate = answer({ action: "migrate" }, "full");

const typeChange: TypeChangeSupport = {
  classify: ({ after, before }) =>
    after.column.dataType === before.column.dataType ? undefined : "may_lose",
  conversionKind: () => "explicit",
  displayTypes: ({ after, before }) => ({
    source: String(before.column.dataType),
    target: String(after.column.dataType),
  }),
  validateFallback: () => undefined,
};

// The cases of the interim check, with the same codes and statements.

test("an empty fill is refused at the destructive statement", () => {
  const [finding, ...others] = check([structure(), structure(drop("full"))], [migrate]).refusals;
  assert.deepEqual(others, []);
  assert.equal(finding!.code, "UncarriedColumn");
  assert.equal(finding!.statement, 1);
  assert.equal(
    finding!.message,
    "drops users.full (answered migrate), but no surviving column's content reads it: write the fill, or answer drop",
  );
  assert.match(check([structure(drop("full"))]).refusals[0]!.message, /\(no answer\)/);
});

test("a read outside an assigned value does not count", () => {
  const filtered = data([literal], {
    reads: [{ column: "full", table: users }],
    rows: { shape: whereFull, sources: [users] },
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
  assert.deepEqual(
    codes([guard(), structure(drop("full")), structure(dropTable)], [], { after: withoutUsers }),
    [],
  );
  assert.deepEqual(
    codes([data([column("full")], { guard: { kind: "integrity" } }), structure(drop("full"))]),
    ["UncarriedColumn"],
  );
});

test("renames, temporary ones included, are followed back to the starting column", () => {
  const old = "__uncutsql_old_full";
  const start = [rename("full", old), add("full")];
  const flows = [...start, structure(drop(old))];
  assert.match(
    check(flows, [migrate], { after: schema }).refusals[0]!.message,
    /^drops users\.full /,
  );
  assert.deepEqual(codes([...start, data([column(old)]), flows[2]!, structure(drop("full"))]), []);
  // The new column of the same name is not the old data.
  assert.deepEqual(
    codes([...start, data([column("full")]), flows[2]!], [migrate], { after: schema }),
    ["UncarriedColumn"],
  );
});

test("a dropped table passes only when each of its columns does", () => {
  const some = data([column("first"), column("id")]);
  const after = { after: withoutUsers };
  const [finding] = check([some, structure(dropTable)], [], after).refusals;
  assert.deepEqual([finding!.code, finding!.statement], ["UncarriedTable", 1]);
  assert.match(finding!.message, /content reads users\.full:/);
  assert.deepEqual(codes([some, data([column("full")]), structure(dropTable)], [], after), []);
  assert.deepEqual(
    codes([some, structure(dropTable)], [answer({ action: "drop" }, "full")], after),
    [],
  );
  assert.deepEqual(codes([structure(dropTable)], [answer({ action: "drop" })], after), []);
});

/** `full` is generated by the files before the checked one. */
const generatedBefore = [
  structure({
    _tag: "TableCreated",
    columns: [
      { column: "first", content: empty },
      { column: "id", content: empty },
      { column: "full", content: empty, generated: { reads: ["first"] } },
    ],
    table: users,
  }),
];

test("a generated column needs no answer or read: with its table, rebuilt, dropped by hand", () => {
  const filled = data([column("first"), column("id")]);
  const gone = { after: withoutUsers, before: generatedBefore };
  assert.deepEqual(codes([filled, structure(dropTable)], [], gone), []);
  const rebuild = [create(["full"]), filled, ...swap];
  assert.deepEqual(codes(rebuild, [], { after: keeping("full"), before: generatedBefore }), []);
  assert.deepEqual(codes([structure(drop("full"))], [], { before: generatedBefore }), []);
  assert.deepEqual(codes([rename("full", "label"), filled, structure(dropTable)], [], gone), []);
  // Once materialized it holds its own data.
  const materialized = structure({ _tag: "ColumnMaterialized", column: "full", table: users });
  assert.deepEqual(
    codes([materialized, structure(drop("full"))], [], { before: generatedBefore }),
    ["UncarriedColumn"],
  );
});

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
const cast: ValueExpression = {
  _tag: "Convert",
  failure: "error",
  from: "text",
  kind: "explicit",
  mayError: true,
  to: "int",
  value: column("full"),
};

test("only a conversion that can change values is destructive", () => {
  const changed = { after: intFull, typeChange };
  // A collation change keeps the column's own values.
  assert.deepEqual(codes([converted(column("full"))], [], { after: schema, typeChange }), []);
  assert.deepEqual(
    codes([converted(cast, "lossless")], [], {
      after: intFull,
      typeChange: { ...typeChange, classify: () => "lossless" },
    }),
    [],
  );
  assert.deepEqual(found([converted(cast, "may_lose")], [], changed), [
    ["UncarriedConversion", 0, "full"],
  ]);
  assert.deepEqual(codes([converted(cast)], [], changed), ["UncarriedConversion"]);
  // Its own converted content does not carry it; a copy in another column does.
  assert.deepEqual(codes([data([column("full")]), converted(cast)], [], changed), []);
});

test("a conversion of a column answered migrate is its fill", () => {
  const changed = { after: intFull, typeChange };
  assert.deepEqual(codes([converted(cast)], [migrate], changed), []);
  // The answer of another column does not count.
  assert.deepEqual(codes([converted(cast)], [answer({ action: "migrate" }, "id")], changed), [
    "UncarriedConversion",
  ]);
  // Dropping the column is still destructive.
  assert.deepEqual(codes([structure(drop("full"))], [migrate], { after: keeping("first", "id") }), [
    "UncarriedColumn",
  ]);
});

test("steps on objects the file created are not checked", () => {
  assert.deepEqual(codes([add("scratch"), structure(drop("scratch"))], [], { after: schema }), []);
});

test("an unmodeled structural statement is refused", () => {
  assert.deepEqual(
    found([structure(), structure({ _tag: "Opaque", tables: "every table" })], [], {
      after: schema,
    }),
    [["UnmodeledStructure", 1, undefined]],
  );
});

test("down is checked against the post-up schema and the generated columns of up", () => {
  // Up added a generated column and a data column; down drops both.
  const before = [
    structure(
      {
        _tag: "ColumnAdded",
        column: "id",
        content: empty,
        generated: { reads: ["first"] },
        table: users,
      },
      { _tag: "ColumnAdded", column: "full", content: empty, table: users },
    ),
  ];
  assert.deepEqual(
    check([structure(drop("id")), structure(drop("full"))], [], {
      after: keeping("first"),
      before,
    }).refusals.map((item) => item.column),
    ["full"],
  );
});

const mood = { name: "mood", schema: "public" };
const sad = { enum: mood, resolution: { action: "migrate" }, value: "sad" };

test("without data flows every migrate answer is refused", () => {
  const { refusals } = checkDataFlows({
    after: schema,
    answers: [migrate, answer({ action: "drop" }, "id"), sad],
    flows: undefined,
    schema,
  });
  assert.deepEqual(
    refusals.map((item) => item.code),
    ["StructuralLossUnchecked", "StructuralLossUnchecked"],
  );
});

// What the net flow adds.

test("a fill into a temporary column dropped later carries nothing", () => {
  const flows = [
    add("scratch"),
    update("scratch", column("full")),
    structure(drop("full")),
    structure(drop("scratch")),
  ];
  assert.deepEqual(found(flows, [migrate]), [["UncarriedColumn", 2, "full"]]);
});

test("a read in a WHERE or a Case condition carries nothing", () => {
  const after = { after: keeping("first", "id", "label") };
  const when: ValueExpression = {
    _tag: "Case",
    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
    branches: [{ then: literal, when: { _tag: "IsNull", negated: false, value: column("full") } }],
    else: empty,
  };
  for (const fill of [update("label", literal, whereFull), update("label", when)]) {
    assert.deepEqual(codes([add("label"), fill, structure(drop("full"))], [migrate], after), [
      "UncarriedColumn",
    ]);
  }
});

test("a migrate fill into a surviving column passes", () => {
  const flows = [add("label"), update("label", column("full")), structure(drop("full"))];
  assert.deepEqual(check(flows, [migrate], { after: keeping("first", "id", "label") }), {
    refusals: [],
    risks: [],
  });
});

test("a type change answered migrate is carried by its own new content", () => {
  const flows = [
    rename("full", "old"),
    add("full"),
    update("full", column("old")),
    structure(drop("old")),
  ];
  assert.deepEqual(check(flows, [migrate], { after: intFull, typeChange }), {
    refusals: [],
    risks: [],
  });
});

test("a column of an enum with a migrated label removal is carried, not corresponded", () => {
  const moods = database(table("users", all, { full: { kind: "enum", ...mood } }), archived);
  const extra = { after: moods, schema: moods };
  const remap: ValueExpression = {
    _tag: "Case",
    branches: [
      {
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: literal,
        when: { _tag: "Compare", left: column("old"), op: "=", right: literal },
      },
    ],
    else: column("old"),
  };
  const start = [rename("full", "old"), add("full")];
  const dropOld = structure(drop("old"));
  assert.deepEqual(check([...start, update("full", remap), dropOld], [sad], extra), {
    refusals: [],
    risks: [],
  });
  assert.deepEqual(found([...start, dropOld], [sad], extra), [["UncarriedColumn", 2, "full"]]);
});

test("an authored copy that may lose or repeat rows is a risk", () => {
  const shapes: [RowShape, string][] = [
    [whereFull, "copies only the rows of `users` matching its condition"],
    [{ _tag: "MayMultiply" }, "may copy a row of `users` more than once"],
  ];
  for (const [shape, text] of shapes) {
    assert.deepEqual(check([create(all), copy(all, shape), ...swap], [], { after: schema }), {
      refusals: [],
      risks: [{ statement: 1, text }],
    });
  }
  const people = { name: "people" };
  assert.deepEqual(
    check([create(["id"], people), copy(["id"], { _tag: "Opaque" }, people)], [], {
      after: database(table("users", all), table("people", ["id"]), archived),
    }),
    {
      refusals: [],
      risks: [{ statement: 1, text: "copies an unmodeled selection of the rows of `users`" }],
    },
  );
  assert.deepEqual(check([create(all), copy(all), ...swap], [], { after: schema }), {
    refusals: [],
    risks: [],
  });
});

const keptFirst = "changes `users.first`, which the schema change keeps as `users.first`";

test("an UPDATE of a kept column is a risk at its statement, before a rebuild too", () => {
  const changed = update("first", literal);
  const after = { after: schema };
  assert.deepEqual(check([structure(), changed], [], after), {
    refusals: [],
    risks: [{ statement: 1, text: keptFirst }],
  });
  assert.deepEqual(check([changed, create(all), copy(all), ...swap], [], after), {
    refusals: [],
    risks: [{ statement: 0, text: keptFirst }],
  });
});

test("a kept column dropped and added again is unexpected content", () => {
  const [finding, ...others] = check([structure(drop("full")), add("full")], [], {
    after: schema,
  }).refusals;
  assert.deepEqual(others, []);
  assert.deepEqual([finding!.code, finding!.statement], ["UnexpectedContent", 1]);
  assert.equal(
    finding!.message,
    "changes users.full, which the schema change keeps as `users.full`: write the change as a data statement, or answer the type change of users.full migrate",
  );
});

test("an authored conversion is unexpected content, whatever the loss answer", () => {
  const authored: ValueExpression = { _tag: "Opaque", reads: [{ column: "full", table: users }] };
  assert.deepEqual(
    found([converted(authored, "may_lose")], [answer({ action: "accept_loss" }, "full")], {
      after: intFull,
      typeChange,
    }),
    [["UnexpectedContent", 0, "full"]],
  );
});

test("a side write on a kept table is a risk on the firing flow", () => {
  const firing = data([literal], { sideWrites: [users] });
  const result = check([firing], [], { after: schema });
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(
    risks([firing], [], { after: schema }).filter(([, text]) => String(text).includes("users.")),
    all.map((name) => [
      0,
      `changes \`users.${name}\`, which the schema change keeps as \`users.${name}\``,
    ]),
  );
});

test("generated columns are not corresponded", () => {
  const regenerate = structure({
    _tag: "ColumnAdded",
    column: "full",
    content: empty,
    generated: { reads: ["first"] },
    table: users,
  });
  assert.deepEqual(
    check([structure(drop("full")), regenerate], [], { after: schema, before: generatedBefore }),
    { refusals: [], risks: [] },
  );
  // A data column that becomes generated loses its data.
  assert.deepEqual(codes([structure(drop("full")), regenerate], [], { after: schema }), [
    "UncarriedColumn",
  ]);
});

test("a down checked with inverted renames treats an inverted rename as identity", () => {
  const up = [
    {
      candidates: ["label"],
      column: "full",
      id: "full",
      question: "",
      resolution: { action: "rename", target: "label" },
      table: users,
    },
  ] satisfies MigrationDecision[];
  const down = { after: schema, schema: keeping("first", "id", "label") };
  const answers = invertRenameDecisions(up);
  assert.deepEqual(check([rename("label", "full")], answers, down), { refusals: [], risks: [] });
  assert.deepEqual(codes([add("full"), structure(drop("label"))], answers, down), [
    "UnexpectedContent",
  ]);
  assert.deepEqual(codes([add("full"), structure(drop("label"))], [], down), ["UncarriedColumn"]);
});

/** `into` generated from `full` renamed away, `between`, then materialized and the old dropped. */
const copied = (into: string, ...between: StatementFlow[]) => [
  rename("full", "__uncutsql_old_full"),
  structure({
    _tag: "ColumnAdded",
    column: into,
    content: column("__uncutsql_old_full"),
    generated: { reads: ["__uncutsql_old_full"] },
    table: users,
  }),
  ...between,
  structure({ _tag: "ColumnMaterialized", column: into, table: users }),
  structure(drop("__uncutsql_old_full")),
];
const overwrite = update("__uncutsql_old_full", literal);

test("a materialized copy under the same name keeps the column without an answer", () => {
  assert.deepEqual(check(copied("full"), [], { after: schema }), { refusals: [], risks: [] });
  // A write to the source before the materialization is asked about.
  assert.deepEqual(risks(copied("full", overwrite), [], { after: schema }), [
    [2, "changes `users.full`, which the schema change keeps as `users.full`"],
  ]);
  // The copy is no successor under another name: the overwritten source is lost with the drop.
  assert.deepEqual(
    codes(copied("label", overwrite), [], { after: keeping("first", "id", "label") }),
    ["UncarriedColumn"],
  );
});

test("refusals are in statement order", () => {
  assert.deepEqual(
    found([add("full2"), structure(drop("first")), structure(drop("full"))], [], {
      after: keeping("id", "full2"),
    }),
    [
      ["UncarriedColumn", 1, "first"],
      ["UncarriedColumn", 2, "full"],
    ],
  );
});

const harmless = (flows: readonly StatementFlow[]) =>
  run(flows).harmlessWrites.map((item) => [item.statement, item.columns]);
const eq = (left: ValueExpression, right: ValueExpression): Condition => ({
  _tag: "Compare",
  left,
  op: "=",
  right,
});
const isNull = (name: string): Condition => ({
  _tag: "IsNull",
  negated: false,
  value: column(name),
});
const where = (condition: Condition): RowShape => ({ _tag: "Filtered", condition });
const added = (name: string, content: ValueExpression): StatementFlow =>
  structure({ _tag: "ColumnAdded", column: name, content, table: users });

test("the first write to a created column is harmless, a second one is not", () => {
  assert.deepEqual(harmless([add("age"), update("age", literal), update("age", literal)]), [
    [1, ["age"]],
    [2, []],
  ]);
});

test("a statement lowered to no step writes nothing", () => {
  assert.deepEqual(harmless([structure()]), [[0, "every column"]]);
});

test("a starting column is not created, also under a new name", () => {
  assert.deepEqual(harmless([rename("full", "name"), update("name", literal)]), [[1, []]]);
});

test("a created column of a table the file inserted into is not harmless", () => {
  const insert = data([], {
    assignments: [{ column: "id", value: literal }],
    rows: { shape: total, sources: [] },
    target: users,
    write: "insert",
  });
  assert.deepEqual(harmless([add("age"), insert, update("age", literal)]).at(-1), [2, []]);
});

test("every write into a table without rows is harmless", () => {
  const into = { name: "fresh" };
  const insert = copy(["id"], total, into);
  const wipe = data([], {
    rows: { shape: total, sources: [into] },
    target: into,
    write: "delete",
  });
  assert.deepEqual(harmless([create(["id"], into), insert]), [[1, "every column"]]);
  assert.deepEqual(harmless([create(["id"], into), insert, wipe, insert]).at(-1), [
    3,
    "every column",
  ]);
  assert.deepEqual(harmless([create(["id"], into), insert, insert]).at(-1), [2, []]);
});

test("a new table an unmodeled write reached may hold rows", () => {
  const into = { name: "fresh" };
  const fires = data([literal], { sideWrites: [into] });
  assert.deepEqual(harmless([create(["id"], into), fires, copy(["id"], total, into)]).at(-1), [
    2,
    [],
  ]);
});

test("a fill of the rows where a column IS NULL is harmless for that column only", () => {
  const fill = data([], {
    assignments: ["full", "first"].map((name) => ({ column: name, value: literal })),
    rows: { shape: where(isNull("full")), sources: [users] },
    target: users,
  });
  assert.deepEqual(harmless([fill]), [[0, ["full"]]]);
  const conjunct = where({ _tag: "And", conditions: [isNull("id"), isNull("full")] });
  assert.deepEqual(harmless([update("full", literal, conjunct)]), [[0, ["full"]]]);
});

const other: ValueExpression = { _tag: "Literal", value: "y" };
const defaulted = (condition: Condition) => ({
  ...update("full", other, where(condition)),
  defaults: [{ column: "full", value: literal }],
});

test("a fill of the rows holding the default is harmless", () => {
  assert.deepEqual(harmless([defaulted(eq(column("full"), literal))]), [[0, ["full"]]]);
  assert.deepEqual(harmless([defaulted(eq(literal, column("full")))]), [[0, ["full"]]]);
  assert.deepEqual(harmless([defaulted(eq(column("full"), other))]), [[0, []]]);
  assert.deepEqual(harmless([update("full", other, where(eq(column("full"), literal)))]), [
    [0, []],
  ]);
});

test("a default-guarded update after a write to the column is asked about", () => {
  assert.deepEqual(harmless([update("full", other), defaulted(eq(column("full"), literal))]), [
    [0, []],
    [1, []],
  ]);
});

test("a default-guarded update after an insert into the table is asked about", () => {
  const insert = data([], {
    assignments: [{ column: "id", value: literal }],
    rows: { shape: total, sources: [] },
    target: users,
    write: "insert",
  });
  assert.deepEqual(harmless([insert, defaulted(eq(column("full"), literal))]).at(-1), [1, []]);
});

test("the creation content of an unwritten column is a default", () => {
  const fill = update("age", empty, where(eq(column("age"), literal)));
  assert.deepEqual(harmless([added("age", literal), fill]).at(-1), [1, ["age"]]);
  assert.deepEqual(harmless([added("age", literal), fill, fill]).at(-1), [2, []]);
});

test("the creation content is no default once the table was inserted into", () => {
  const insert = data([], {
    assignments: [{ column: "id", value: literal }],
    rows: { shape: total, sources: [] },
    target: users,
    write: "insert",
  });
  const fill = update("age", empty, where(eq(column("age"), literal)));
  assert.deepEqual(harmless([added("age", literal), insert, fill]).at(-1), [2, []]);
});

test("a disjunction with another column or a negation of IS NULL proves nothing", () => {
  for (const condition of [
    { _tag: "Or", conditions: [isNull("full"), isNull("id")] },
    { _tag: "Not", condition: isNull("full") },
    { _tag: "IsNull", negated: true, value: column("full") },
    isNull("id"),
  ] satisfies Condition[]) {
    assert.deepEqual(harmless([update("full", literal, where(condition))]), [[0, []]]);
  }
});

const compare = (
  op: "=" | "!=" | ">",
  value: SchemaValue,
  name = "full",
): Extract<Condition, { _tag: "Compare" }> => ({
  _tag: "Compare",
  left: column(name),
  op,
  right: { _tag: "Literal", value },
});
const not = (condition: Condition): Condition => ({ _tag: "Not", condition });
const and = (...conditions: Condition[]): Condition => ({ _tag: "And", conditions });
const or = (...conditions: Condition[]): Condition => ({ _tag: "Or", conditions });
const opaque: Condition = { _tag: "OpaqueCondition", reads: [] };

test("a condition true only for NULL or the default needs no answer", () => {
  for (const condition of [
    or(isNull("full"), compare("=", "x")),
    not({ _tag: "IsNull", negated: true, value: column("full") }),
    and(isNull("full"), compare(">", 3, "id")),
    and(and(isNull("full"))),
    not(compare("!=", "x")),
    not(or(not(isNull("full")), compare("=", "y"))),
    and(opaque, isNull("full")),
  ]) {
    assert.deepEqual(harmless([defaulted(condition)]), [[0, ["full"]]]);
  }
});

test("a condition that may be true for another value is asked about", () => {
  for (const condition of [
    or(isNull("full"), isNull("id")),
    not(compare("=", 0)),
    or(compare("=", "x"), compare("=", "y")),
    or(opaque, isNull("full")),
    not(and(isNull("full"), opaque)),
    compare(">", "x"),
  ]) {
    assert.deepEqual(harmless([defaulted(condition)]), [[0, []]]);
  }
});

test("an update that may match a row twice is asked about", () => {
  const joined = data([], {
    assignments: [{ column: "first", value: { _tag: "Opaque", reads: [] } }],
    rows: { shape: { _tag: "MayMultiply" }, sources: [users, archive] },
    target: users,
  });
  assert.deepEqual(
    risks([joined], [], { after: schema }).filter(([, text]) => String(text).startsWith("may")),
    [
      [
        0,
        "may update a row of `users` from more than one row of `archive`, keeping an arbitrary one",
      ],
    ],
  );
});

const numberText: ValueExpression = {
  _tag: "Literal",
  domain: { kind: "text", values: ["12abc"] },
  value: "12abc",
};
const into = (target: string, nullable = true) => ({
  accepts: { nullable, values: [{ kind: "integer" as const }] },
  column: target,
});
const fitting = (value: ValueExpression, extra: Partial<DataFlow> = {}) =>
  data([value], { domains: { reads: [], targets: [into("target0")] }, ...extra });
const fitRefusals = (flow: DataFlow) =>
  run([flow], [], { after: schema }).refusals.filter((item) => item.code === "NeverFits");

test("a value that never fits is refused at its statement", () => {
  const [finding, ...others] = fitRefusals(fitting(numberText));
  assert.deepEqual(others, []);
  assert.deepEqual([finding!.statement, finding!.table, finding!.column], [0, archive, "target0"]);
  assert.equal(
    finding!.message,
    "writes a value that never fits archive.target0: it is text '12abc', and the column holds integer",
  );
});

test("a column read is judged by what the flow says it holds", () => {
  const holds = { null: "never" as const, values: [{ kind: "text" as const }] };
  const domains = {
    reads: [{ column: { column: "full", table: users }, holds }],
    targets: [into("target0")],
  };
  assert.equal(fitRefusals(fitting(column("full"), { domains })).length, 1);
  assert.deepEqual(fitRefusals(fitting(column("first"), { domains })), []);
});

test("may not fit, no domains, no target entry and guards are not refused", () => {
  const required = { reads: [], targets: [into("target0", false)] };
  const maybe: ValueExpression = { _tag: "Opaque", reads: [] };
  assert.deepEqual(fitRefusals(fitting(maybe, { domains: required })), []);
  assert.deepEqual(fitRefusals(data([numberText])), []);
  assert.deepEqual(fitRefusals(fitting(numberText, { domains: { reads: [], targets: [] } })), []);
  assert.deepEqual(fitRefusals(fitting(numberText, { guard: { kind: "integrity" } })), []);
});

const requiredTarget = { reads: [], targets: [into("target0", false)] };
const writing = (value: ValueExpression, extra: Partial<DataFlow> = {}) =>
  run([fitting(value, { domains: requiredTarget, ...extra })], [], { after: schema });
const nullChecks = (extra: Partial<DataFlow>) => {
  const { emptyOnly, refusals } = writing({ _tag: "Null" }, extra);
  return [
    emptyOnly.map(({ text }) => text),
    refusals.filter(({ code }) => code === "NeverFits").length,
  ];
};

test("an altered literal is refused, also as a CASE result", () => {
  const altered: ValueExpression = {
    _tag: "Literal",
    altered: { stored: "12", written: "'0012'" },
    value: 12,
  };
  const choice: ValueExpression = {
    _tag: "Case",
    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
    branches: [{ then: altered, when: { _tag: "OpaqueCondition", reads: [] } }],
    else: { _tag: "Null" },
  };
  for (const value of [altered, choice]) {
    const [finding, ...others] = writing(value, {
      domains: { reads: [], targets: [] },
    }).refusals.filter(({ code }) => code === "AlteredLiteral");
    assert.deepEqual(others, []);
    assert.equal(
      finding!.message,
      "writes '0012' into archive.target0, which would store 12, not '0012'. Write the value as the column stores it.",
    );
  }
  assert.deepEqual(
    writing(altered, { guard: { kind: "integrity" } }).refusals.filter(
      ({ code }) => code === "AlteredLiteral",
    ),
    [],
  );
});

test("NULL into NOT NULL succeeds only if no row is written, unless rows come from VALUES", () => {
  const rows = (shape: "Total" | "Opaque", ...sources: (typeof users)[]) => ({
    shape: { _tag: shape },
    sources,
  });
  assert.deepEqual(nullChecks({ rows: rows("Total", users), write: "insert" }), [
    ["succeeds only if users is empty"],
    0,
  ]);
  assert.deepEqual(nullChecks({ rows: rows("Opaque", users), write: "insert" }), [
    ["succeeds only if no row of users is written"],
    0,
  ]);
  assert.deepEqual(nullChecks({ rows: rows("Total"), write: "update" }), [
    ["succeeds only if archive is empty"],
    0,
  ]);
  assert.deepEqual(nullChecks({ rows: rows("Opaque"), write: "update" }), [
    ["succeeds only if no row of archive is written"],
    0,
  ]);
  assert.deepEqual(nullChecks({ rows: rows("Total"), write: "insert" }), [[], 1]);
  // Only the NULL verdict depends on the rows.
  const text = writing(numberText, { rows: rows("Total", users), write: "insert" });
  assert.deepEqual(text.emptyOnly, []);
  assert.equal(text.refusals.filter(({ code }) => code === "NeverFits").length, 1);
});

const unknown: ValueExpression = { _tag: "Opaque", reads: [] };
/** The checks of `flows` with a hook that records its requests and gives `answer`. */
const hooked = (
  flows: readonly StatementFlow[],
  answer: (request: FitGuardRequest) => FitGuardAnswer = ({ column: name }) => ({
    _tag: "Guard",
    statements: [`check ${name}`],
  }),
) => {
  const requests: FitGuardRequest[] = [];
  const result = run(flows, [], {
    after: schema,
    fitGuard: (request) => {
      requests.push(request);
      return answer(request);
    },
  });
  return { ...result, requests };
};
const fitCodes = ({ refusals }: ReturnType<typeof run>) =>
  refusals.map(({ code }) => code).filter((code) => /Fit|Altered/.test(String(code)));

test("a write that may not fit is guarded as the hook answers, one entry per statement", () => {
  const targets = [into("target0"), into("target1")];
  const model = schema.tables[1]!;
  const flow = data([unknown, unknown], { domains: { reads: [], table: model, targets } });
  const result = hooked([flow]);
  assert.deepEqual(result.fitGuards, [
    { statement: 0, statements: ["check target0", "check target1"] },
  ]);
  assert.deepEqual(fitCodes(result), []);
  const { reason, source, ...request } = result.requests[0]!;
  assert.deepEqual(request, {
    column: "target0",
    model,
    rows: flow.rows,
    select: "all",
    table: archive,
    target: targets[0]!.accepts,
    write: "update",
  });
  assert.deepEqual(source, { null: "maybe", values: "anything" });
  assert.ok(reason);
});

test("no guard needed adds nothing, and no guard possible refuses the statement", () => {
  const needless = hooked([fitting(unknown)], () => ({ _tag: "NoGuardNeeded" }));
  assert.deepEqual([needless.fitGuards, fitCodes(needless)], [[], []]);
  const refused = hooked([fitting(unknown)], () => ({
    _tag: "NoGuardPossible",
    coercion: "it rounds",
  }));
  assert.deepEqual(refused.fitGuards, []);
  const [finding] = refused.refusals.filter(({ code }) => code === "NoFitGuard");
  assert.deepEqual([finding!.statement, finding!.table, finding!.column], [0, archive, "target0"]);
  assert.equal(
    finding!.message,
    `writes a value into archive.target0 that the engine may alter without a trace: ${refused.requests[0]!.reason}; it rounds. Write the conversion explicitly, for example with CAST.`,
  );
});

test("without a hook a write that may not fit is ignored", () => {
  const result = run([fitting(unknown)], [], { after: schema });
  assert.deepEqual([result.fitGuards, fitCodes(result)], [[], []]);
});

test("explicit conversions, plumbing, guards and the other verdicts are not asked", () => {
  const convert = (kind: "explicit" | "implicit"): ValueExpression => ({
    _tag: "Convert",
    failure: "garbage",
    from: "text",
    kind,
    mayError: false,
    to: "int",
    value: unknown,
  });
  const asked = (...flows: StatementFlow[]) => hooked(flows).requests.length;
  assert.equal(asked(fitting(convert("explicit"))), 0);
  assert.equal(asked(fitting(convert("implicit"))), 1);
  assert.equal(asked(fitting(unknown, { guard: { kind: "integrity" } })), 0);
  assert.equal(
    asked(fitting(unknown, { guard: { column: "target0", kind: "fit", table: archive } })),
    0,
  );
  const domains = { reads: [], targets: [into("first")] };
  assert.equal(asked(create(all), { ...copy(all), domains }, ...swap), 0);
  // The same copy of some rows only is authored.
  assert.equal(asked(create(all), { ...copy(all, whereFull), domains }, ...swap), 1);
  const altered: ValueExpression = {
    _tag: "Literal",
    altered: { stored: "12", written: "'0012'" },
    value: 12,
  };
  for (const [value, code] of [
    [numberText, "NeverFits"],
    [altered, "AlteredLiteral"],
  ] as const) {
    const result = hooked([fitting(value)]);
    assert.deepEqual([result.requests, fitCodes(result)], [[], [code]]);
  }
});

test("rows can be selected for a total update and a first write into a created table", () => {
  const selected = (...flows: StatementFlow[]) => hooked(flows).requests.map((item) => item.select);
  const insert = fitting(unknown, { write: "insert" });
  const renamed = { name: "renamed" };
  assert.deepEqual(selected(fitting(unknown)), ["all"]);
  assert.deepEqual(selected(fitting(unknown, { rows: { shape: whereFull, sources: [users] } })), [
    "none",
  ]);
  assert.deepEqual(selected(insert), ["none"]);
  assert.deepEqual(selected(create(["target0"], archive), insert, insert), ["all", "none"]);
  assert.deepEqual(
    selected(
      create(["target0"]),
      structure({ _tag: "TableRenamed", from: temporary, to: renamed }),
      { ...insert, target: renamed },
    ),
    ["all"],
  );
  const triggering = data([], { sideWrites: [archive], target: users });
  assert.deepEqual(selected(create(["target0"], archive), triggering, insert), ["none"]);
});

test("a fit guard does not stand for a drop or type change guard", () => {
  const guard = data([], {
    guard: { column: "full", kind: "fit", table: users },
    target: users,
    write: "none",
  });
  assert.deepEqual(codes([guard, structure(drop("full"))]), ["UncarriedColumn"]);
  assert.ok(
    codes([guard, converted(cast, "may_lose")], [], { after: intFull, typeChange }).includes(
      "UncarriedConversion",
    ),
  );
});

// Several flows of one statement (ADR 0054 Decision 2).

/** The checks of one statement whose flows are `flows`. */
const together = (flows: readonly StatementFlow[], extra: Extra = {}) =>
  checkDataFlows({ after: schema, answers: [], flows, schema, ...extra });

test("a statement's flows read before its steps destroy anything", () => {
  const archiveFull = data([column("full")]);
  const { refusals } = together([structure(drop("full")), archiveFull], { after: withoutFull });
  assert.deepEqual(refusals, []);
});

test("fit and loss are checked for every flow of a statement", () => {
  const flows = [
    fitting(numberText),
    data([], {
      assignments: [{ column: "first", value: literal }],
      domains: { reads: [], targets: [into("first")] },
      rows: { shape: whereFull, sources: [users] },
      target: users,
      write: "insert",
    }),
  ];
  const result = together(flows, {
    fitGuard: () => ({ _tag: "NoGuardPossible", coercion: "it rounds" }),
  });
  assert.deepEqual(
    result.refusals.map((item) => [item.code, item.statement, item.table]),
    [
      ["NeverFits", 0, archive],
      ["NoFitGuard", 0, users],
    ],
  );
  assert.ok(
    result.risks.some(
      ({ statement, text }) =>
        statement === 0 && text === "copies only the rows of `users` matching its condition",
    ),
  );
  assert.equal(result.harmlessWrites.length, 1);
});

test("a statement has one entry of fit guards and of harmless writes", () => {
  const targets = [into("target0"), into("first")];
  const result = together(
    [
      data([unknown], { domains: { reads: [], targets } }),
      data([], {
        assignments: [{ column: "first", value: unknown }],
        domains: { reads: [], targets },
        target: users,
      }),
    ],
    { fitGuard: ({ column: name }) => ({ _tag: "Guard", statements: [`check ${name}`] }) },
  );
  assert.deepEqual(result.fitGuards, [
    { statement: 0, statements: ["check target0", "check first"] },
  ]);
  assert.deepEqual(result.harmlessWrites, [{ columns: [], statement: 0 }]);
});

test("writes of one table are checked as unpredictable", () => {
  const result = together([fitting(numberText), fitting(numberText)]);
  assert.deepEqual(
    result.refusals.filter(({ code }) => code === "NeverFits"),
    [],
  );
});

test("a write into a table the statement creates destroys nothing", () => {
  const { harmlessWrites } = together([create(["first"]), copy(["first"])]);
  assert.deepEqual(harmlessWrites, [{ columns: "every column", statement: 0 }]);
});

// MYF-05 (ADR 0065 Decision 3.5): input-only proofs and exact per-version domain lookup.

const at = (name: string, version: number, from: TableIdentity = users): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: from,
  version,
});

test("a versioned read carries no input data", () => {
  // Absent and explicit 0 read the input, as before versions.
  assert.deepEqual(codes([data([column("full")]), structure(drop("full"))]), []);
  assert.deepEqual(codes([data([at("full", 0)]), structure(drop("full"))]), []);
  // A positive or malformed version reads statement-local content: the drop is refused.
  assert.deepEqual(codes([data([at("full", 1)]), structure(drop("full"))]), ["UncarriedColumn"]);
  assert.deepEqual(codes([data([at("full", -1)]), structure(drop("full"))]), ["UncarriedColumn"]);
  const opaque: ValueExpression = {
    _tag: "Opaque",
    reads: [{ column: "full", table: users, version: 1 }],
  };
  assert.deepEqual(codes([data([opaque]), structure(drop("full"))]), ["UncarriedColumn"]);
});

test("a versioned conversion keeps no values", () => {
  const changed = { after: intFull, typeChange };
  // An input read (absent or 0) of the column itself keeps its values, as before versions.
  assert.deepEqual(codes([converted(column("full"))], [], { after: schema, typeChange }), []);
  assert.deepEqual(codes([converted(at("full", 0))], [], { after: schema, typeChange }), []);
  // A positive or malformed version reads statement-local content: the conversion keeps no values
  // and is no expected input conversion either, so it is authored and refused twice.
  assert.deepEqual(codes([converted(at("full", 1))], [], changed), [
    "UncarriedConversion",
    "UnexpectedContent",
  ]);
  assert.deepEqual(codes([converted(at("full", -1))], [], changed), [
    "UncarriedConversion",
    "UnexpectedContent",
  ]);
  // A lossless classification proves nothing either: the whole proof is input-only.
  assert.deepEqual(codes([converted(at("full", 1), "lossless")], [], changed), [
    "UncarriedConversion",
    "UnexpectedContent",
  ]);
  assert.deepEqual(codes([converted(at("full", -1), "lossless")], [], changed), [
    "UncarriedConversion",
    "UnexpectedContent",
  ]);
  // Nested reads count too: a conversion wrapping a versioned read keeps no values.
  assert.deepEqual(codes([converted({ ...cast, value: at("full", 1) }, "lossless")], [], changed), [
    "UncarriedConversion",
    "UnexpectedContent",
  ]);
  // Controls: input-only reads keep values under a lossless classification, absent and 0 alike.
  assert.deepEqual(codes([converted(cast, "lossless")], [], changed), []);
  assert.deepEqual(
    codes([converted({ ...cast, value: at("full", 0) }, "lossless")], [], changed),
    [],
  );
});

test("a positive read is judged by its own version's domain only", () => {
  const text = { null: "never" as const, values: [{ kind: "text" as const }] };
  const integer = { null: "never" as const, values: [{ kind: "integer" as const }] };
  const targets = [into("full")];
  type Reads = NonNullable<DataFlow["domains"]>["reads"];
  // A backed update: id is assigned first, so full := id@1 reads what id was assigned.
  const backed = (read: ValueExpression, reads: Reads, shape: RowShape = total) =>
    data([], {
      assignments: [
        { column: "id", value: literal },
        { column: "full", value: read },
      ],
      domains: { reads, targets },
      rows: { shape, sources: [users] },
      target: users,
    });
  const refused = (flow: DataFlow) => fitRefusals(flow).map((item) => [item.table, item.column]);
  // The versioned entry holds: text never fits the integer column, integer does.
  assert.deepEqual(
    refused(
      backed(at("id", 1), [{ column: { column: "id", table: users, version: 1 }, holds: text }]),
    ),
    [[users, "full"]],
  );
  assert.deepEqual(
    refused(
      backed(at("id", 1), [{ column: { column: "id", table: users, version: 1 }, holds: integer }]),
    ),
    [],
  );
  // Absent and 0 share the input key, in both directions.
  assert.deepEqual(
    refused(
      backed(column("id"), [{ column: { column: "id", table: users, version: 0 }, holds: text }]),
    ),
    [[users, "full"]],
  );
  assert.deepEqual(
    refused(backed(at("id", 0), [{ column: { column: "id", table: users }, holds: text }])),
    [[users, "full"]],
  );
  // No fallback to the input version's domain: the positive read is unknown, asked as anything.
  const fallback = backed(at("id", 1), [{ column: { column: "id", table: users }, holds: text }]);
  assert.deepEqual(refused(fallback), []);
  const asked = hooked([fallback]).requests;
  assert.deepEqual(
    asked.map(({ source }) => source),
    [{ null: "maybe", values: "anything" }],
  );
  // Duplicate entries at the same version prove nothing.
  assert.deepEqual(
    refused(
      backed(at("id", 1), [
        { column: { column: "id", table: users, version: 1 }, holds: text },
        { column: { column: "id", table: users, version: 1 }, holds: text },
      ]),
    ),
    [],
  );
  // A future version: the flow backs only the latest prior ordinal.
  assert.deepEqual(
    refused(
      backed(at("id", 2), [{ column: { column: "id", table: users, version: 2 }, holds: text }]),
    ),
    [],
  );
  // A cross-table read is not backed by this flow.
  assert.deepEqual(
    refused(
      backed(at("id", 1, archive), [
        { column: { column: "id", table: archive, version: 1 }, holds: text },
      ]),
    ),
    [],
  );
  // A Filtered shape disqualifies the backing altogether.
  assert.deepEqual(
    refused(
      backed(
        at("id", 1),
        [{ column: { column: "id", table: users, version: 1 }, holds: text }],
        whereFull,
      ),
    ),
    [],
  );
  // Duplicate assignment targets disqualify the backing too.
  assert.deepEqual(
    refused(
      data([], {
        assignments: [
          { column: "id", value: literal },
          { column: "id", value: literal },
          { column: "full", value: at("id", 1) },
        ],
        domains: {
          reads: [{ column: { column: "id", table: users, version: 1 }, holds: text }],
          targets,
        },
        rows: { shape: total, sources: [users] },
        target: users,
      }),
    ),
    [],
  );
});

test("a versioned read selects no rows for the fit guard", () => {
  const select = (read: ValueExpression) => {
    const flow = data([], {
      assignments: [
        { column: "id", value: literal },
        { column: "full", value: read },
      ],
      domains: { reads: [], targets: [into("full")] },
      rows: { shape: total, sources: [users] },
      target: users,
    });
    return hooked([flow]).requests.map((item) => item.select);
  };
  const opaque = (version?: number): ValueExpression => ({
    _tag: "Opaque",
    reads: [{ column: "id", table: users, ...(version === undefined ? {} : { version }) }],
  });
  assert.deepEqual(select(opaque()), ["all"]);
  assert.deepEqual(select(opaque(0)), ["all"]);
  assert.deepEqual(select(opaque(1)), ["none"]);
  assert.deepEqual(select(opaque(-1)), ["none"]);
});

test("a side-writing second flow disqualifies the backing and its domain lookup", () => {
  const text = { null: "never" as const, values: [{ kind: "text" as const }] };
  const backed = data([], {
    assignments: [
      { column: "id", value: literal },
      { column: "full", value: at("id", 1) },
    ],
    domains: {
      reads: [{ column: { column: "id", table: users, version: 1 }, holds: text }],
      targets: [into("full")],
    },
    rows: { shape: total, sources: [users] },
    target: users,
  });
  const neverFits = (flows: readonly StatementFlow[]) =>
    together(flows)
      .refusals.filter((item) => item.code === "NeverFits")
      .map((item) => [item.table, item.column]);
  const asked = (flows: readonly StatementFlow[]) => {
    const requests: FitGuardRequest[] = [];
    together(flows, {
      fitGuard: (request) => {
        requests.push(request);
        return { _tag: "Guard", statements: [`check ${request.column}`] };
      },
    });
    return requests;
  };
  // The single backed update trusts its own version's domain.
  assert.deepEqual(neverFits([backed]), [[users, "full"]]);
  // A genuinely read-only second flow keeps the backing and the lookup.
  assert.deepEqual(neverFits([backed, data([], { write: "none" })]), [[users, "full"]]);
  // A read-only flow that side-writes is a content writer: no backing, no trusted domain, and
  // the fit guard is asked about the unknown domain rather than the versioned entry.
  const sideWriteCases: DataFlow["sideWrites"][] = [[users], "every table"];
  for (const sideWrites of sideWriteCases) {
    const flows = [backed, data([], { sideWrites, write: "none" })];
    assert.deepEqual(neverFits(flows), [], JSON.stringify(sideWrites));
    assert.deepEqual(
      asked(flows).map((request) => request.source),
      [{ null: "maybe", values: "anything" }],
      JSON.stringify(sideWrites),
    );
  }
});

test("a positive or malformed conjunct makes the condition opaque for harmless writes", () => {
  const fill = (condition: Condition) => ({
    ...update("full", other, where(condition)),
    defaults: [{ column: "full", value: literal }],
  });
  const conjunct = (id: ValueExpression): Condition => ({
    _tag: "And",
    conditions: [eq(column("full"), literal), eq(id, other)],
  });
  // Input-only conjuncts keep the default proof, absent and explicit 0 alike.
  assert.deepEqual(harmless([fill(conjunct(column("id")))]), [[0, ["full"]]]);
  assert.deepEqual(harmless([fill(conjunct(at("id", 0)))]), [[0, ["full"]]]);
  // A positive or malformed conjunct reads statement-local content: no harmless column is proven.
  assert.deepEqual(harmless([fill(conjunct(at("id", 1)))]), [[0, []]]);
  assert.deepEqual(harmless([fill(conjunct(at("id", -1)))]), [[0, []]]);
  // The same column makes the version gate sharp: recognized at input, skipped when versioned.
  const sameColumn = (value: ValueExpression): Condition => ({
    _tag: "And",
    conditions: [eq(column("full"), literal), eq(value, other)],
  });
  assert.deepEqual(harmless([fill(sameColumn(at("full", 0)))]), [[0, ["full"]]]);
  assert.deepEqual(harmless([fill(sameColumn(at("full", 1)))]), [[0, []]]);
  assert.deepEqual(harmless([fill(sameColumn(at("full", -1)))]), [[0, []]]);
});

test("a fit guard request carries the normalized row shape", () => {
  const guessing = (condition: Condition) =>
    data([unknown], {
      domains: { reads: [], targets: [into("target0")] },
      rows: { shape: where(condition), sources: [users] },
    });
  const rowsOf = (flow: DataFlow) => hooked([flow]).requests[0]!.rows;
  const input = guessing(eq(column("full"), literal));
  const explicitZero = guessing(eq(at("full", 0), literal));
  // Input-only conditions pass through unchanged, absent and explicit 0 alike.
  assert.deepEqual(rowsOf(input), input.rows);
  assert.deepEqual(rowsOf(explicitZero), explicitZero.rows);
  // A positive or malformed condition reads statement-local content: exactly Opaque.
  for (const version of [1, -1]) {
    const flow = guessing(eq(at("full", version), literal));
    assert.deepEqual(rowsOf(flow), { shape: { _tag: "Opaque" }, sources: [users] });
  }
});

test("a candidate with any side writes of its own loses backing and its domain lookup", () => {
  const text = { null: "never" as const, values: [{ kind: "text" as const }] };
  const candidate = (sideWrites: DataFlow["sideWrites"]) =>
    data([], {
      assignments: [
        { column: "id", value: literal },
        { column: "full", value: at("id", 1) },
      ],
      domains: {
        reads: [{ column: { column: "id", table: users, version: 1 }, holds: text }],
        targets: [into("full")],
      },
      rows: { shape: total, sources: [users] },
      sideWrites,
      target: users,
    });
  const neverFits = (flows: readonly StatementFlow[]) =>
    together(flows)
      .refusals.filter((item) => item.code === "NeverFits")
      .map((item) => [item.table, item.column]);
  const asked = (flows: readonly StatementFlow[]) => {
    const requests: FitGuardRequest[] = [];
    together(flows, {
      fitGuard: (request) => {
        requests.push(request);
        return { _tag: "Guard", statements: [`check ${request.column}`] };
      },
    });
    return requests;
  };
  // Empty side writes keep the backing and the exact domain lookup.
  assert.deepEqual(neverFits([candidate([])]), [[users, "full"]]);
  // Own target, other table and every table alike: no backing, no trusted domain — the fit guard
  // is asked about the unknown domain rather than the versioned entry.
  const cases: DataFlow["sideWrites"][] = [[users], [archive], "every table"];
  for (const sideWrites of cases) {
    const flows = [candidate(sideWrites)];
    assert.deepEqual(neverFits(flows), [], JSON.stringify(sideWrites));
    assert.deepEqual(
      asked(flows).map((request) => request.source),
      [{ null: "maybe", values: "anything" }],
      JSON.stringify(sideWrites),
    );
  }
});

test("a guarded side-writing second flow also disqualifies the backing and its domain lookup", () => {
  const text = { null: "never" as const, values: [{ kind: "text" as const }] };
  const backed = data([], {
    assignments: [
      { column: "id", value: literal },
      { column: "full", value: at("id", 1) },
    ],
    domains: {
      reads: [{ column: { column: "id", table: users, version: 1 }, holds: text }],
      targets: [into("full")],
    },
    rows: { shape: total, sources: [users] },
    target: users,
  });
  const neverFits = (flows: readonly StatementFlow[]) =>
    together(flows)
      .refusals.filter((item) => item.code === "NeverFits")
      .map((item) => [item.table, item.column]);
  const asked = (flows: readonly StatementFlow[]) => {
    const requests: FitGuardRequest[] = [];
    together(flows, {
      fitGuard: (request) => {
        requests.push(request);
        return { _tag: "Guard", statements: [`check ${request.column}`] };
      },
    });
    return requests;
  };
  // A side-writing flow counts as a content writer regardless of guard: no backing, no trusted
  // domain — the fit guard is asked about the unknown domain rather than the versioned entry.
  const flows = [
    backed,
    data([], { guard: { kind: "integrity" }, sideWrites: [users], write: "none" }),
  ];
  assert.deepEqual(neverFits(flows), []);
  assert.deepEqual(
    asked(flows).map((request) => request.source),
    [{ null: "maybe", values: "anything" }],
  );
  // A guarded additional flow without side writes keeps the backing and the trusted domain.
  assert.deepEqual(neverFits([backed, data([], { guard: { kind: "integrity" }, write: "none" })]), [
    [users, "full"],
  ]);
});
