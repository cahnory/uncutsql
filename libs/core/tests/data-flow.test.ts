import assert from "node:assert/strict";
import { test } from "node:test";

import {
  columnsRead,
  flowDiagnostic,
  statementGroups,
  superficiallyEqual,
  valueReads,
} from "../src/data-flow.ts";
import {
  classifyFlows,
  generatedColumns,
  overlappingWrites,
  readsAfterWrite,
  sameStructuralKey,
  structuralKey,
  tableKey,
  tableStatements,
} from "../src/index.ts";
import type {
  DatabaseSchema,
  DataFlow,
  MigrationDecision,
  StatementFlow,
  StructureStep,
  TypeChangeSupport,
  ValueExpression,
} from "../src/index.ts";

const table = (name: string, columns: Record<string, string>) => ({
  columns: Object.entries(columns).map(([column, dataType]) => ({
    constraints: [],
    dataType,
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});
const schema = (...tables: ReturnType<typeof table>[]) => ({ tables }) as unknown as DatabaseSchema;

const users = { name: "users" };
const temporary = { name: "__new_users" };
const before = schema(table("users", { age: "text", id: "integer", name: "text" }));
const after = schema(
  table("users", { age: "integer", full_name: "text", id: "integer", score: "integer" }),
);

const typeChange: TypeChangeSupport = {
  classify: ({ after: to, before: from }) =>
    from.column.dataType === to.column.dataType ? undefined : "both",
  conversionKind: () => "explicit",
  displayTypes: ({ after: to, before: from }) => ({
    source: String(from.column.dataType),
    target: String(to.column.dataType),
  }),
  validateFallback: () => undefined,
};

const column = (name: string, from = users): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: from,
});
const convert = (value: ValueExpression): ValueExpression => ({
  _tag: "Convert",
  failure: "garbage",
  from: "text",
  kind: "explicit",
  mayError: false,
  to: "integer",
  value,
});
const zero: ValueExpression = { _tag: "Literal", value: 0 };

const renameName: MigrationDecision = {
  candidates: ["full_name"],
  column: "name",
  id: "rename",
  question: "",
  resolution: { action: "rename", target: "full_name" },
  table: users,
};
const typeAnswer = (
  resolution: Extract<MigrationDecision, { kind: unknown }>["resolution"],
): MigrationDecision => ({
  column: "age",
  id: "type",
  kind: "type_change_failure",
  question: "",
  resolution,
  table: users,
});

const create: StatementFlow = {
  _tag: "StructureFlow",
  statement: 0,
  steps: [
    {
      _tag: "TableCreated",
      columns: [
        { column: "id", content: { _tag: "Null" } },
        { column: "age", content: { _tag: "Null" } },
        { column: "full_name", content: { _tag: "Null" } },
        { column: "score", content: zero },
      ],
      table: temporary,
    },
  ],
};
const swap: StatementFlow = {
  _tag: "StructureFlow",
  statement: 2,
  steps: [
    { _tag: "TableDropped", table: users },
    { _tag: "TableRenamed", from: temporary, to: users },
  ],
};

const flow = (over: Partial<DataFlow> = {}): DataFlow => ({
  _tag: "DataFlow",
  assignments: [],
  mayAbort: true,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [users] },
  sideWrites: [],
  statement: 1,
  target: temporary,
  write: "insert",
  ...over,
});
const copy = (values: Record<string, ValueExpression> = {}, over: Partial<DataFlow> = {}) =>
  flow({
    assignments: Object.entries({
      age: convert(column("age")),
      full_name: column("name"),
      id: column("id"),
      score: zero,
      ...values,
    }).map(([name, value]) => ({ column: name, value })),
    ...over,
  });

const classify = (data: DataFlow, decisions: readonly MigrationDecision[] = [renameName]) =>
  classifyFlows({ after, before, decisions, flows: [create, data, swap], typeChange })[0]!.class;

test("a rebuild copy through a temporary table, with an answered rename, is plumbing", () => {
  assert.deepEqual(
    classifyFlows({
      after,
      before,
      decisions: [renameName],
      flows: [create, copy(), swap],
      typeChange,
    }),
    [{ class: "plumbing", statement: 1 }],
  );
});

test("a copy of the old column without the rename answer is authored", () => {
  assert.equal(classify(copy(), []), "authored");
});

type Branch = Extract<ValueExpression, { _tag: "Case" }>["branches"][number];
// oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
const branch = (when: Branch["when"], then: ValueExpression): Branch => ({ then, when });
const fallback = (otherwise: ValueExpression, reads = "age"): ValueExpression => ({
  _tag: "Case",
  branches: [
    branch({ _tag: "IsNull", negated: false, value: column("age") }, { _tag: "Null" }),
    branch(
      { _tag: "OpaqueCondition", reads: [{ column: reads, table: users }] },
      convert(column("age")),
    ),
  ],
  else: otherwise,
});

test("the fallback Case around the conversion is plumbing when answered", () => {
  const decisions = [renameName, typeAnswer({ fallback: { literal: 0 } })];
  assert.equal(classify(copy({ age: fallback(zero) }), decisions), "plumbing");
  // PostgreSQL writes the literal cast to the target type.
  assert.equal(classify(copy({ age: fallback(convert(zero)) }), decisions), "plumbing");
  assert.equal(classify(copy({ age: fallback({ _tag: "Null" }) }), decisions), "authored");
  assert.equal(classify(copy({ age: fallback(zero, "id") }), decisions), "authored");
  assert.equal(classify(copy({ age: fallback(zero) })), "authored");
});

test("the conversion of a column answered migrate is authored", () => {
  assert.equal(classify(copy(), [renameName, typeAnswer({ action: "migrate" })]), "authored");
});

test("the expected conversion includes the kind the dialect states", () => {
  const implicit = (value: ValueExpression): ValueExpression => ({
    ...(convert(value) as Extract<ValueExpression, { _tag: "Convert" }>),
    kind: "implicit",
  });
  const run = (kind: "explicit" | "implicit", value: ValueExpression) =>
    classifyFlows({
      after,
      before,
      decisions: [renameName],
      flows: [create, copy({ age: value }), swap],
      typeChange: { ...typeChange, conversionKind: () => kind },
    })[0]!.class;
  assert.equal(run("explicit", convert(column("age"))), "plumbing");
  assert.equal(run("implicit", implicit(column("age"))), "plumbing");
  assert.equal(run("explicit", implicit(column("age"))), "authored");
  assert.equal(run("implicit", convert(column("age"))), "authored");
});

test("a fallback Case around a conversion of the wrong kind is authored", () => {
  const decisions = [renameName, typeAnswer({ fallback: { literal: 0 } })];
  assert.equal(
    classifyFlows({
      after,
      before,
      decisions,
      flows: [create, copy({ age: fallback(zero) }), swap],
      typeChange: { ...typeChange, conversionKind: () => "implicit" },
    })[0]!.class,
    "authored",
  );
});

test("semantic changes to a copy are authored", () => {
  const filtered = {
    rows: {
      shape: {
        _tag: "Filtered" as const,
        condition: { _tag: "IsNull" as const, negated: true, value: column("id") },
      },
      sources: [users],
    },
  };
  for (const data of [
    copy({}, filtered),
    copy({ full_name: column("id"), id: column("name") }),
    copy({ id: convert(column("id")) }),
    copy({ age: column("age") }),
    copy({ score: { _tag: "Literal", value: 1 } }),
    copy({}, { sideWrites: [{ name: "audit" }] }),
    copy({}, { reads: "every table" }),
    copy({}, { rows: { shape: { _tag: "Total" }, sources: [{ name: "other" }] } }),
    copy({}, { target: users }),
  ]) {
    assert.equal(classify(data), "authored");
  }
});

test("an unmodeled default does not explain an unmodeled value", () => {
  const opaque: ValueExpression = { _tag: "Opaque", reads: [] };
  const flows: StatementFlow[] = [
    {
      ...create,
      steps: [
        { _tag: "TableCreated", columns: [{ column: "score", content: opaque }], table: temporary },
      ],
    },
    flow({ assignments: [{ column: "score", value: opaque }] }),
    swap,
  ];
  assert.equal(
    classifyFlows({ after, before, decisions: [], flows, typeChange })[0]!.class,
    "authored",
  );
});

test("an added column filled with its default in place is plumbing", () => {
  const flows: StatementFlow[] = [
    {
      _tag: "StructureFlow",
      statement: 0,
      steps: [{ _tag: "ColumnAdded", column: "score", content: zero, table: users }],
    },
    flow({
      assignments: [{ column: "score", value: zero }],
      target: users,
      write: "update",
    }),
  ];
  assert.equal(
    classifyFlows({ after, before, decisions: [], flows, typeChange })[0]!.class,
    "plumbing",
  );
});

test("a rebuild copy of a column the file added earlier is plumbing", () => {
  const added: StatementFlow = {
    _tag: "StructureFlow",
    statement: 0,
    steps: [{ _tag: "ColumnAdded", column: "score", content: { _tag: "Null" }, table: users }],
  };
  const run = (value: ValueExpression) =>
    classifyFlows({
      after,
      before,
      decisions: [],
      flows: [added, create, flow({ assignments: [{ column: "score", value }] }), swap],
      typeChange,
    })[0]!.class;
  assert.equal(run(column("score")), "plumbing");
  assert.equal(run(column("id")), "authored");
});

test("a conversion step is classified like an assignment", () => {
  const converted = (value: ValueExpression): StatementFlow => ({
    _tag: "StructureFlow",
    document: 1,
    statement: 0,
    steps: [{ _tag: "ColumnConverted", column: "age", table: users, value }],
  });
  const run = (value: ValueExpression) =>
    classifyFlows({ after, before, decisions: [], flows: [converted(value)], typeChange });
  assert.deepEqual(run(convert(column("age"))), [{ class: "plumbing", document: 1, statement: 0 }]);
  assert.equal(run(column("age"))[0]!.class, "authored");
});

test("guard flows are plumbing and Opaque statements are authored", () => {
  const guard = flow({ guard: { kind: "drop", table: users }, target: { name: "scratch" } });
  const opaque = flow({
    reads: "every table",
    rows: { shape: { _tag: "Opaque" }, sources: [] },
    sideWrites: "every table",
  });
  assert.equal(classify(guard), "plumbing");
  assert.equal(
    classify(flow({ guard: { kind: "integrity" }, reads: "every table", write: "none" })),
    "plumbing",
  );
  assert.equal(classify(opaque), "authored");
  assert.equal(classify(copy({ age: { _tag: "Opaque", reads: [] } })), "authored");
});

test("superficial equality ignores location and assignment order only", () => {
  const data = copy();
  const reordered = { ...data, assignments: data.assignments.toReversed(), statement: 7 };
  assert.ok(superficiallyEqual(data, reordered));
  assert.ok(!superficiallyEqual(data, copy({ age: column("age") })));
  assert.ok(superficiallyEqual(data, data));
});

test("superficial equality is false for flows holding an unmodeled part", () => {
  const opaque = (reads: string): ValueExpression => ({
    _tag: "Opaque",
    reads: [{ column: reads, table: users }],
  });
  const opaqueCondition = {
    _tag: "OpaqueCondition",
    reads: [{ column: "age", table: users }],
  } as const;
  const unmodeled: Record<string, DataFlow> = {
    "a Filtered row shape with an opaque condition": copy(
      {},
      { rows: { shape: { _tag: "Filtered", condition: opaqueCondition }, sources: [users] } },
    ),
    "an opaque Case branch condition": copy({ age: fallback(zero) }),
    "an Opaque inside Call": copy({
      age: {
        _tag: "Call",
        args: [opaque("age")],
        function: "lower",
        mayError: false,
        volatile: false,
      },
    }),
    "an Opaque inside Convert": copy({ age: convert(opaque("age")) }),
    "an Opaque row shape": copy({}, { rows: { shape: { _tag: "Opaque" }, sources: [users] } }),
    "every table read": copy({}, { reads: "every table" }),
    "every table side write": copy({}, { sideWrites: "every table" }),
  };
  for (const [name, data] of Object.entries(unmodeled)) {
    assert.ok(!superficiallyEqual(data, data), `${name} is not equal to itself`);
  }
  assert.ok(
    !superficiallyEqual(copy({ age: opaque("age") }), copy({ age: opaque("age") })),
    "two Opaque values with the same reads are not equal",
  );
  assert.ok(
    !superficiallyEqual(copy({ age: opaque("age") }), copy({ age: opaque("name") })),
    "Opaque values with different reads are not equal",
  );
});

test("writes overlap on the same target and columns", () => {
  const update = (name: string, over: Partial<DataFlow> = {}) =>
    flow({
      assignments: [{ column: name, value: zero }],
      target: users,
      write: "update",
      ...over,
    });
  const audit = { name: "audit" };
  const remove = flow({ target: users, write: "delete" });
  const overlap: [DataFlow, DataFlow][] = [
    [update("age"), update("age")],
    [update("age"), remove],
    [update("age"), flow({ target: users, write: "truncate" })],
    [update("age", { sideWrites: "every table" }), update("id", { target: audit })],
    [update("age", { sideWrites: [audit] }), update("id", { target: audit })],
    [update("age", { target: audit }), update("id", { sideWrites: [audit] })],
  ];
  const disjoint: [DataFlow, DataFlow][] = [
    [update("age"), update("id")],
    [update("age"), update("age", { target: audit })],
    [remove, update("age", { target: audit })],
    [remove, flow({ target: undefined as never, write: "none" })],
  ];
  for (const [a, b] of overlap) {
    assert.ok(overlappingWrites(a, b) && overlappingWrites(b, a));
  }
  for (const [a, b] of disjoint) {
    assert.ok(!overlappingWrites(a, b) && !overlappingWrites(b, a));
  }
});

test("a later flow reads what an earlier one wrote", () => {
  const audit = { name: "audit" };
  const write = flow({
    assignments: [{ column: "age", value: zero }],
    target: users,
    write: "update",
  });
  const query = (over: Partial<DataFlow> = {}) => flow({ write: "none", ...over });
  const reading = (column: string, table = users) => query({ reads: [{ column, table }] });
  const everyRead = query({ reads: "every table" });
  const after: [DataFlow, DataFlow][] = [
    [write, reading("age")],
    [flow({ target: users, write: "delete" }), reading("id")],
    [query({ sideWrites: [audit] }), reading("id", audit)],
    [query({ sideWrites: "every table" }), reading("id", audit)],
    [write, everyRead],
    [query({ sideWrites: [audit] }), everyRead],
  ];
  const apart: [DataFlow, DataFlow][] = [
    [write, reading("id")],
    [write, reading("age", audit)],
    [write, query()],
    [query(), everyRead],
    // The order matters: the earlier flow only reads.
    [reading("age"), write],
  ];
  for (const [earlier, later] of after) {
    assert.ok(readsAfterWrite(earlier, later));
  }
  for (const [earlier, later] of apart) {
    assert.ok(!readsAfterWrite(earlier, later));
  }
});

const structure = (...steps: StructureStep[]): StatementFlow => ({
  _tag: "StructureFlow",
  statement: 0,
  steps,
});
const nothing: ValueExpression = { _tag: "Null" };
const created = (target: { name: string }): StructureStep => ({
  _tag: "TableCreated",
  columns: [
    { column: "first", content: nothing },
    { column: "full", content: nothing, generated: { reads: ["first", "last"] } },
    { column: "last", content: nothing },
  ],
  table: target,
});
const generatedAfter = (...steps: StructureStep[]) =>
  Object.fromEntries(
    [...generatedColumns([structure(created(users)), structure(...steps)])].map(
      ([key, columns]) => [key, Object.fromEntries(columns)],
    ),
  );
const key = tableKey(users);

test("generated columns follow renames, in their reads too, and drops", () => {
  assert.deepEqual(generatedAfter(), { [key]: { full: ["first", "last"] } });
  assert.deepEqual(
    generatedAfter(
      { _tag: "ColumnRenamed", from: "first", table: users, to: "z" },
      { _tag: "ColumnRenamed", from: "full", table: users, to: "label" },
    ),
    { [key]: { label: ["last", "z"] } },
  );
  assert.deepEqual(generatedAfter({ _tag: "TableRenamed", from: users, to: temporary }), {
    [tableKey(temporary)]: { full: ["first", "last"] },
  });
  assert.deepEqual(generatedAfter({ _tag: "ColumnDropped", column: "full", table: users }), {});
  assert.deepEqual(generatedAfter({ _tag: "TableDropped", table: users }), {});
});

test("a rebuild carries the replacement's generated columns to the table", () => {
  const replaced: StructureStep[] = [
    { _tag: "TableDropped", table: users },
    { _tag: "TableRenamed", from: temporary, to: users },
  ];
  assert.deepEqual(generatedAfter(created(temporary), ...replaced), {
    [key]: { full: ["first", "last"] },
  });
  const plain: StructureStep = {
    _tag: "TableCreated",
    columns: [{ column: "full", content: nothing }],
    table: temporary,
  };
  assert.deepEqual(generatedAfter(plain, ...replaced), {});
});

test("added, recomputed and materialized columns replace the entry; Opaque keeps it", () => {
  const added: StructureStep = {
    _tag: "ColumnAdded",
    column: "initial",
    content: nothing,
    generated: { reads: ["first"] },
    table: users,
  };
  assert.deepEqual(
    generatedAfter(added, { _tag: "ColumnRecomputed", column: "full", reads: [], table: users }),
    { [key]: { full: [], initial: ["first"] } },
  );
  assert.deepEqual(
    generatedAfter({ _tag: "ColumnMaterialized", column: "full", table: users }),
    {},
  );
  assert.deepEqual(
    generatedAfter({ _tag: "ColumnAdded", column: "full", content: nothing, table: users }),
    {},
  );
  assert.deepEqual(generatedAfter({ _tag: "Opaque", tables: "every table" }), {
    [key]: { full: ["first", "last"] },
  });
});

test("a finding is located at the statement", () => {
  assert.deepEqual(flowDiagnostic(flow({ document: 2 }), { code: "Code", message: "Message" }), {
    code: "Code",
    document: 2,
    message: "Message",
    side: "after",
    statement: 1,
    table: temporary,
  });
  assert.equal(
    flowDiagnostic(flow(), { code: "C", column: "age", message: "M", table: users }).column,
    "age",
  );
});

test("domains do not change what the correspondence expects", () => {
  const stated: ValueExpression = { ...zero, domain: { kind: "integer" } } as ValueExpression;
  const typed = { ...convert(column("age")), domain: { kind: "integer" } } as ValueExpression;
  assert.equal(classify(copy({ score: stated })), "plumbing");
  assert.equal(classify(copy({ age: typed })), "plumbing");
});

test("a column conversion is keyed by its table and column", () => {
  const converted = structure({
    _tag: "ColumnConverted",
    column: "age",
    table: users,
    value: convert(column("age")),
  });
  const found = structuralKey([converted], 0);
  assert.deepEqual(found, { column: "age", kind: "convert", table: users });
  assert.ok(sameStructuralKey(found!, { column: "age", kind: "convert", table: { ...users } }));
  for (const other of [
    { column: "id", kind: "convert", table: users },
    { column: "age", kind: "convert", table: temporary },
    { kind: "rebuild", table: users },
  ] as const) {
    assert.ok(!sameStructuralKey(found!, other));
  }
});

test("the statements of a table are those with a step or a write on it", () => {
  const other = { name: "other" };
  const at = (statement: number, found: StatementFlow): StatementFlow => ({ ...found, statement });
  const flows = [
    at(0, structure({ _tag: "ColumnRenamed", from: "age", table: users, to: "old" })),
    at(1, structure({ _tag: "ColumnAdded", column: "age", content: nothing, table: users })),
    // A statement without a step, one on another table and a dropped type.
    at(2, structure()),
    at(3, structure({ _tag: "ColumnDropped", column: "age", table: other })),
    at(4, structure({ _tag: "TypeDropped", type: users })),
    at(5, flow({ target: users, write: "update" })),
    // A guard writes nothing, and reading the table is not enough.
    at(6, flow({ target: users, write: "none" })),
    at(7, flow({ target: other, write: "insert" })),
    at(8, structure({ _tag: "TableRenamed", from: temporary, to: users })),
    at(9, structure({ _tag: "Opaque", tables: "every table" })),
    at(10, structure({ _tag: "Opaque", tables: [other] })),
    // Listed once.
    at(11, structure({ _tag: "TableDropped", table: users })),
    at(11, structure({ _tag: "TableCreated", columns: [], table: users })),
    // Altered without a step, as its NOT NULL or a sequence it owns.
    at(12, { _tag: "StructureFlow", statement: 0, steps: [], touches: [users] }),
    at(13, { _tag: "StructureFlow", statement: 0, steps: [], touches: [other] }),
  ];
  assert.deepEqual(tableStatements(flows, users), [0, 1, 5, 8, 9, 11, 12]);
});

test("only the copy of a rebuild is keyed, by the rebuilt table", () => {
  const flows = [create, copy(), swap];
  assert.deepEqual(structuralKey(flows, 1), { kind: "rebuild", table: users });
  assert.equal(structuralKey(flows, 0), undefined);
  assert.equal(structuralKey(flows, 2), undefined);
  const keyed = (...found: StatementFlow[]) => structuralKey(found, 1);
  // A fill, a create and insert without rename, and a rename without drop.
  assert.equal(keyed(create, flow({ target: users, write: "update" }), swap), undefined);
  assert.equal(keyed(create, copy()), undefined);
  const renamed: StatementFlow = {
    ...structure({ _tag: "TableRenamed", from: temporary, to: users }),
    statement: 2,
  };
  assert.equal(keyed(create, copy(), renamed), undefined);
  assert.equal(keyed(copy(), swap), undefined);
});

// MYF-05 (ADR 0065 Decision 3.5): statement-local read versions.

const at = (name: string, version: number, from = users): ValueExpression => ({
  _tag: "Column",
  column: name,
  table: from,
  version,
});

const versionedUpdate = (assignments: DataFlow["assignments"]): DataFlow =>
  flow({
    assignments,
    target: users,
    write: "update",
  });

test("columnsRead and valueReads keep the versions the dialect stated", () => {
  const value: ValueExpression = {
    _tag: "Case",
    branches: [
      {
        // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
        then: at("id", 1),
        when: { _tag: "IsNull", negated: false, value: at("age", 2) },
      },
    ],
    else: convert(at("name", 0)),
  };
  assert.deepEqual(columnsRead(value), [
    { _tag: "Column", column: "age", table: users, version: 2 },
    { _tag: "Column", column: "id", table: users, version: 1 },
    { _tag: "Column", column: "name", table: users, version: 0 },
  ]);
  assert.deepEqual(valueReads(value), [
    { _tag: "Column", column: "id", table: users, version: 1 },
    { _tag: "Column", column: "name", table: users, version: 0 },
  ]);
  assert.deepEqual(
    columnsRead({ _tag: "Opaque", reads: [{ column: "age", table: users, version: 3 }] }),
    [{ column: "age", table: users, version: 3 }],
  );
});

test("backed positive versions make assignment order significant", () => {
  const a = versionedUpdate([
    { column: "age", value: at("id", 0) },
    { column: "score", value: at("age", 1) },
    { column: "id", value: zero },
  ]);
  const b = versionedUpdate([
    { column: "age", value: at("id", 0) },
    { column: "id", value: zero },
    { column: "score", value: at("age", 1) },
  ]);
  assert.ok(superficiallyEqual(a, a));
  assert.ok(superficiallyEqual(b, b));
  assert.ok(!superficiallyEqual(a, b), "the same assignments in another order differ");
  // Location and domain metadata stay excluded.
  assert.ok(superficiallyEqual(a, { ...a, statement: 7 }));
  assert.ok(superficiallyEqual(a, { ...a, domains: { reads: [], targets: [] } }));
});

test("a malformed or unbacked version proves no superficial equality", () => {
  const cases: Record<string, DataFlow> = {
    "a future version": versionedUpdate([
      { column: "age", value: at("id", 0) },
      { column: "score", value: at("age", 2) },
    ]),
    "a malformed version in an assignment": versionedUpdate([
      { column: "age", value: at("id", -1) },
    ]),
    "a malformed version in the flow reads": flow({
      reads: [{ column: "id", table: users, version: -1 }],
      target: users,
      write: "update",
    }),
    "a positive version in a flow that is no backed update": copy({ full_name: at("name", 1) }),
    "a positive version no earlier assignment backs": versionedUpdate([
      { column: "score", value: at("age", 1) },
    ]),
  };
  for (const [name, data] of Object.entries(cases)) {
    assert.ok(!superficiallyEqual(data, data), `${name} is not equal to itself`);
  }
});

test("a versioned read is authored, not plumbing", () => {
  assert.equal(classify(copy({ full_name: at("name", 0) })), "plumbing");
  assert.equal(classify(copy({ full_name: at("name", 1) })), "authored");
  assert.equal(classify(copy({ full_name: at("name", -1) })), "authored");
});

test("readsAfterWrite ignores read versions", () => {
  const write = flow({
    assignments: [{ column: "age", value: zero }],
    target: users,
    write: "update",
  });
  const reading = (version: number) =>
    flow({ reads: [{ column: "age", table: users, version }], write: "none" });
  assert.ok(readsAfterWrite(write, reading(0)));
  assert.ok(readsAfterWrite(write, reading(1)));
  assert.ok(readsAfterWrite(write, reading(-1)));
});

test("the collision transformation preserves read versions", () => {
  const a = versionedUpdate([{ column: "age", value: at("id", 2) }]);
  const b = versionedUpdate([{ column: "score", value: zero }]);
  const [group] = statementGroups([a, b]);
  assert.equal(group?.length, 2);
  const [first, second] = group ?? [];
  assert.deepEqual(first, {
    ...a,
    assignments: [
      {
        column: "age",
        value: { _tag: "Opaque", reads: [{ column: "id", table: users, version: 2 }] },
      },
    ],
    rows: { ...a.rows, shape: { _tag: "Opaque" } },
  });
  assert.deepEqual(second, {
    ...b,
    assignments: [{ column: "score", value: { _tag: "Opaque", reads: [] } }],
    rows: { ...b.rows, shape: { _tag: "Opaque" } },
  });
});

test("the collision transformation omits input versions from the rebuilt reads", () => {
  const b = versionedUpdate([{ column: "score", value: zero }]);
  const rebuilt = (a: DataFlow) => {
    const [group] = statementGroups([a, b]);
    const flow = group?.[0];
    assert.equal(flow?._tag, "DataFlow");
    return (flow as DataFlow).assignments[0]!.value;
  };
  // Absent and explicit 0 read the input: the rebuilt reads reconstruct exactly as at HEAD.
  for (const value of [column("id"), at("id", 0)]) {
    assert.deepEqual(rebuilt(versionedUpdate([{ column: "age", value }])), {
      _tag: "Opaque",
      reads: [{ column: "id", table: users }],
    });
    assert.equal(
      JSON.stringify(rebuilt(versionedUpdate([{ column: "age", value }]))),
      '{"_tag":"Opaque","reads":[{"column":"id","table":{"name":"users"}}]}',
    );
  }
  // Positive and malformed versions are preserved: erasing them would read them as the input.
  for (const version of [2, -1]) {
    assert.deepEqual(rebuilt(versionedUpdate([{ column: "age", value: at("id", version) }])), {
      _tag: "Opaque",
      reads: [{ column: "id", table: users, version }],
    });
  }
});
