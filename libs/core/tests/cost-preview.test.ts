// Cost preview (ADR 0049 Decision 7), on hand-written flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { superficiallyEqual } from "../src/data-flow.ts";
import { costPreview } from "../src/index.ts";
import type {
  CostItem,
  DataFlow,
  RowShape,
  StatementFlow,
  StructureStep,
  TableIdentity,
} from "../src/index.ts";

const person = { name: "person", schema: "public" };
const city = { name: "city", schema: "public" };

const structure = (
  statement: number,
  costs: readonly CostItem[] = [],
  steps: readonly StructureStep[] = [],
): StatementFlow => ({ _tag: "StructureFlow", costs, statement, steps });

const data = (statement: number, fields: Partial<DataFlow> = {}): DataFlow => ({
  _tag: "DataFlow",
  assignments: [],
  mayAbort: false,
  reads: [],
  rows: { shape: { _tag: "Total" }, sources: [] },
  sideWrites: [],
  statement,
  target: person,
  write: "update",
  ...fields,
});

const lock = (
  table: TableIdentity | undefined,
  blocks: "reads and writes" | "writes" = "reads and writes",
  mode = "ACCESS EXCLUSIVE",
): CostItem => ({ _tag: "Lock", blocks, mode, ...(table ? { table } : {}) });

const lines = (flows: readonly StatementFlow[]) =>
  costPreview(flows).map(({ statement, text }) => [statement, text]);

test("each item kind is one line naming its table", () => {
  const flows = [
    structure(0, [
      { _tag: "Rewrite", table: person },
      { _tag: "IndexBuild", index: "person_name", table: person },
    ]),
    structure(
      1,
      (["guard", "not null", "check", "unique", "foreign key"] as const).map((reason) => ({
        _tag: "Scan",
        reason,
        table: city,
      })),
    ),
    data(2, {
      costs: [{ _tag: "TriggersFire", table: person, triggers: ["audit", "touch"] }],
      write: "insert",
    }),
  ];

  assert.deepEqual(lines(flows), [
    [0, "rewrites every row of public.person and rebuilds its indexes"],
    [0, "builds index person_name on public.person"],
    [1, "scans public.city to check a guard"],
    [1, "scans public.city to check NOT NULL"],
    [1, "scans public.city to check a CHECK constraint"],
    [1, "scans public.city to check uniqueness"],
    [1, "scans public.city to check a foreign key"],
    [2, "may insert rows into public.person"],
    [2, "fires triggers audit and touch on public.person"],
  ]);
});

test("a data flow says the rows it may write, by write and shape", () => {
  const shapes: readonly RowShape[] = [
    { _tag: "Total" },
    { _tag: "Filtered", condition: { _tag: "OpaqueCondition", reads: [] } },
    { _tag: "MayMultiply" },
    { _tag: "Opaque" },
  ];
  const shaped = (write: "update" | "delete") =>
    lines(shapes.map((shape, at) => data(at, { rows: { shape, sources: [] }, write }))).map(
      ([, text]) => text,
    );

  for (const write of ["update", "delete"] as const) {
    assert.deepEqual(shaped(write), [
      `may ${write} every row of public.person`,
      `may ${write} the rows of public.person matching its condition`,
      `may ${write} an unmodeled selection of rows of public.person`,
      `may ${write} an unmodeled selection of rows of public.person`,
    ]);
  }
  const { target: _target, ...severalTables } = data(1, {
    rows: { shape: { _tag: "Total" }, sources: [person, city] },
    write: "truncate",
  });
  assert.deepEqual(
    lines([
      data(0, { rows: { shape: { _tag: "Total" }, sources: [city] }, write: "insert" }),
      severalTables,
      data(2, { write: "none" }),
    ]),
    [
      [0, "may insert rows into public.person from public.city"],
      [1, "may delete every row of public.person and public.city"],
    ],
  );
});

test("a guard or a rewriting data flow has no rows line", () => {
  assert.deepEqual(
    lines([
      data(0, {
        costs: [{ _tag: "Scan", reason: "guard", table: person }],
        guard: { kind: "drop", table: person },
        write: "insert",
      }),
      data(1, { costs: [{ _tag: "Rewrite", table: person }], write: "insert" }),
    ]),
    [
      [0, "scans public.person to check a guard"],
      [1, "rewrites every row of public.person and rebuilds its indexes"],
    ],
  );
});

test("a lock is reported once, where its strongest blocks is first taken", () => {
  const flows = [
    structure(0, [lock(person, "writes", "SHARE"), lock(city, "writes", "SHARE")]),
    structure(1, [lock(person)]),
    structure(2, [lock(person), lock(city, "writes", "SHARE ROW EXCLUSIVE")]),
  ];

  assert.deepEqual(lines(flows), [
    [0, "SHARE lock: writes of public.city wait until commit"],
    [1, "ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit"],
  ]);
});

test("a lock lists the later statements that write its table, across renames", () => {
  const people = { name: "people", schema: "public" };
  const flows = [
    structure(3, [lock(person)]),
    data(4),
    data(5, { target: city }),
    structure(
      6,
      [lock(person)],
      [{ _tag: "TableRenamed", from: person, to: people } satisfies StructureStep],
    ),
    data(7, { sideWrites: [people], target: city }),
    structure(8, [{ _tag: "Rewrite", table: people }, lock(people)]),
    data(9, { write: "none" }),
    data(10, { guard: { kind: "drop", table: people }, target: people }),
  ];

  assert.equal(
    lines(flows)[0]![1],
    "ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit, through statements 5, 8 and 9",
  );
  assert.equal(lines(flows).filter(([, text]) => String(text).includes("lock:")).length, 1);
});

test("a lock on a table the file created is left out", () => {
  const fresh = { name: "fresh", schema: "public" };
  const moved = { name: "moved", schema: "public" };
  const flows = [
    structure(0, [lock(fresh)], [{ _tag: "TableCreated", columns: [], table: fresh }]),
    structure(1, [lock(fresh)], [{ _tag: "TableRenamed", from: fresh, to: moved }]),
    structure(2, [lock(moved)]),
  ];

  assert.deepEqual(lines(flows), []);
});

test("a table dropped and created again keeps only the old table's lock", () => {
  const flows = [
    structure(0, [lock(person)], [{ _tag: "TableDropped", table: person }]),
    structure(1, [], [{ _tag: "TableCreated", columns: [], table: person }]),
    structure(2, [lock(person)]),
    data(3),
  ];

  assert.deepEqual(lines(flows), [
    [0, "ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit"],
    [3, "may update every row of public.person"],
  ]);
});

test("a database lock lists every later write", () => {
  const flows = [
    data(0, { costs: [lock(undefined, "writes", "RESERVED")] }),
    structure(1, [lock(undefined, "writes", "RESERVED")]),
    data(2, { target: city }),
  ];

  assert.deepEqual(lines(flows), [
    [0, "may update every row of public.person"],
    [0, "RESERVED lock: writes of the database wait until commit, through statement 3"],
    [2, "may update every row of public.city"],
  ]);
});

test("a line keeps its flow's document, and equality ignores costs", () => {
  assert.deepEqual(costPreview([data(0, { document: 1 })]), [
    { document: 1, statement: 0, text: "may update every row of public.person" },
  ]);
  assert.equal(superficiallyEqual(data(0), data(1, { costs: [lock(person)] })), true);
});

test("a note is a line of its statement, in statement order", () => {
  const note = { statement: 0, text: "succeeds only if public.person is empty" };
  assert.deepEqual(costPreview([data(0), data(1, { target: city })], [note]), [
    { statement: 0, text: "may update every row of public.person" },
    note,
    { statement: 1, text: "may update every row of public.city" },
  ]);
});

const statementLock = (
  table: TableIdentity | undefined,
  blocks: "reads and writes" | "writes" = "reads and writes",
  mode = "SHARED_NO_WRITE",
): CostItem => ({
  _tag: "Lock",
  blocks,
  held: "statement",
  mode,
  ...(table ? { table } : {}),
});

test("a statement lock is reported at each statement that takes it", () => {
  const flows = [
    structure(0, [statementLock(person, "writes")]),
    data(1, { costs: [statementLock(person, "writes")] }),
    data(2, { target: city }),
  ];

  assert.deepEqual(lines(flows), [
    [0, "SHARED_NO_WRITE lock: writes of public.person wait until the statement ends"],
    [1, "may update every row of public.person"],
    [1, "SHARED_NO_WRITE lock: writes of public.person wait until the statement ends"],
    [2, "may update every row of public.city"],
  ]);
});

test("a later write to a statement lock's table adds no 'through statement' part", () => {
  assert.deepEqual(
    lines([
      data(0, { costs: [statementLock(person, "writes")] }),
      data(1, { target: person, write: "insert" }),
      data(2, { target: person, write: "delete" }),
    ]),
    [
      [0, "may update every row of public.person"],
      [0, "SHARED_NO_WRITE lock: writes of public.person wait until the statement ends"],
      [1, "may insert rows into public.person"],
      [2, "may delete every row of public.person"],
    ],
  );
});

test("a statement lock and a lock until commit on one table are both reported", () => {
  const flows = [
    structure(0, [statementLock(person, "writes", "SHARE"), lock(person)]),
    data(1, { costs: [statementLock(person, "writes", "SHARE")] }),
  ];

  assert.deepEqual(lines(flows), [
    [0, "SHARE lock: writes of public.person wait until the statement ends"],
    [
      0,
      "ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit, through statement 2",
    ],
    [1, "may update every row of public.person"],
    [1, "SHARE lock: writes of public.person wait until the statement ends"],
  ]);
});

test("a statement lock on a table the file created gives no line", () => {
  const fresh = { name: "fresh", schema: "public" };
  const flows = [
    structure(0, [statementLock(fresh)], [{ _tag: "TableCreated", columns: [], table: fresh }]),
    structure(1, [statementLock(fresh)]),
  ];

  assert.deepEqual(lines(flows), []);
});

test("the flows of one statement share its lines and its locks", () => {
  const costs = [
    lock(person),
    { _tag: "TriggersFire", table: person, triggers: ["audit"] } as const,
  ];
  const flows = [
    data(0, { costs, disjointGroup: 0 }),
    data(0, { costs: [lock(person), costs[1]!], disjointGroup: 0 }),
    data(0, { target: city, write: "insert" }),
    data(1),
  ];

  assert.deepEqual(lines(flows), [
    [0, "may update every row of public.person"],
    [0, "may insert rows into public.city"],
    [
      0,
      "ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit, through statement 2",
    ],
    [0, "fires trigger audit on public.person"],
    [1, "may update every row of public.person"],
  ]);
  // Without the shared group, which rows each writes is unknown.
  assert.deepEqual(lines([data(0), data(0)]), [
    [0, "may update an unmodeled selection of rows of public.person"],
  ]);
});
