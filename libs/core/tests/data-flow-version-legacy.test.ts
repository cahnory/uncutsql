// Legacy characterization for the MYF-05 core version slice (ADR 0065 Decision 3.5): the exact
// current results and serialized bytes of flows whose reads carry no positive version (absent or
// explicit 0 only), pinned against the pre-version implementation. Version-aware composition must
// leave every one of these bytes unchanged; positive or malformed versions take the new paths.
import assert from "node:assert/strict";
import { test } from "node:test";

import { statementGroups, superficiallyEqual } from "../src/data-flow.ts";
import type {
  ColumnRef,
  Condition,
  DatabaseSchema,
  DataFlow,
  RowShape,
  StatementFlow,
  TableIdentity,
  ValueExpression,
} from "../src/index.ts";
import { composeFlows } from "../src/net-flow.ts";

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

const ref = (column: string, from: TableIdentity = users): ColumnRef => ({ column, table: from });
const column = (name: string, from: TableIdentity = users): ValueExpression => ({
  _tag: "Column",
  ...ref(name, from),
});
const versioned = (name: string, version: number): ValueExpression => ({
  _tag: "Column",
  ...ref(name),
  version,
});
const literal = (value: string): ValueExpression => ({ _tag: "Literal", value });
const lower = (value: ValueExpression): ValueExpression => ({
  _tag: "Call",
  args: [value],
  function: "lower",
  mayError: false,
  volatile: false,
});
const isNull = (value: ValueExpression): Condition => ({ _tag: "IsNull", negated: false, value });
const total: RowShape = { _tag: "Total" };
const filtered = (condition: Condition): RowShape => ({ _tag: "Filtered", condition });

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
const update = (
  assignments: readonly { column: string; value: ValueExpression }[],
  shape: RowShape = total,
) => data({ assignments, rows: { shape, sources: [users] } });
const insert = (
  assignments: readonly { column: string; value: ValueExpression }[],
  into: TableIdentity = users,
  sources: readonly TableIdentity[] = [],
  shape: RowShape = total,
) => data({ assignments, rows: { shape, sources }, target: into, write: "insert" });

/** The net flow of a file whose statements are `flows`, numbered in order. */
const compose = (...flows: StatementFlow[]) =>
  composeFlows({ flows: flows.map((flow, statement) => ({ ...flow, statement })), schema });
/** The net flow of one statement whose flows are `flows`. */
const together = (...flows: StatementFlow[]) => composeFlows({ flows, schema });

/** Two updates of one statement whose writes may meet on a row. */
const collisionFlows = [
  update([{ column: "nick", value: column("full_name") }], filtered(isNull(column("nick")))),
  update([{ column: "full_name", value: literal("x") }]),
];

test("legacy: a total update with absent-only reads composes as before", () => {
  assert.equal(
    JSON.stringify(
      compose(
        update([
          { column: "full_name", value: column("nick") },
          { column: "nick", value: column("full_name") },
        ]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"nick","table":{"name":"users"}},"writers":[{"statement":0}]},{"column":"nick","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: explicit 0 reads compose as input reads, erased from the output", () => {
  assert.equal(
    JSON.stringify(
      compose(
        update([
          { column: "full_name", value: versioned("nick", 0) },
          { column: "nick", value: column("full_name") },
        ]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"nick","table":{"name":"users"}},"writers":[{"statement":0}]},{"column":"nick","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: a filtered update keeps its CASE nesting over carried and added rows", () => {
  assert.equal(
    JSON.stringify(
      compose(
        insert([{ column: "full_name", value: literal("A") }]),
        update([{ column: "nick", value: column("full_name") }], filtered(isNull(column("nick")))),
      ),
    ),
    '[{"added":[{"statement":0,"assignments":[{"column":"full_name","value":{"_tag":"Literal","value":"A"}},{"column":"nick","value":{"_tag":"Case","branches":[{"then":{"_tag":"Literal","value":"A"},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Opaque","reads":[]}}}],"else":{"_tag":"Opaque","reads":[]}}}],"rows":{"shape":{"_tag":"Total"},"sources":[]}}],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Case","branches":[{"then":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Column","column":"nick","table":{"name":"users"}}}}],"else":{"_tag":"Column","column":"nick","table":{"name":"users"}}},"writers":[{"statement":1}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: explicit 0 in a filtered condition and value composes as input", () => {
  assert.equal(
    JSON.stringify(
      compose(
        insert([{ column: "full_name", value: literal("A") }]),
        update(
          [{ column: "nick", value: versioned("full_name", 0) }],
          filtered(isNull(versioned("nick", 0))),
        ),
      ),
    ),
    '[{"added":[{"statement":0,"assignments":[{"column":"full_name","value":{"_tag":"Literal","value":"A"}},{"column":"nick","value":{"_tag":"Case","branches":[{"then":{"_tag":"Literal","value":"A"},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Opaque","reads":[]}}}],"else":{"_tag":"Opaque","reads":[]}}}],"rows":{"shape":{"_tag":"Total"},"sources":[]}}],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Case","branches":[{"then":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Column","column":"nick","table":{"name":"users"}}}}],"else":{"_tag":"Column","column":"nick","table":{"name":"users"}}},"writers":[{"statement":1}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: duplicate assignment targets without reads keep last-wins", () => {
  assert.equal(
    JSON.stringify(
      compose(
        update([
          { column: "nick", value: literal("a") },
          { column: "nick", value: literal("b") },
        ]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Literal","value":"b"},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: duplicate assignment targets with reads read the statement input", () => {
  assert.equal(
    JSON.stringify(
      compose(
        update([
          { column: "nick", value: column("full_name") },
          { column: "nick", value: lower(column("nick")) },
        ]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Call","args":[{"_tag":"Column","column":"nick","table":{"name":"users"}}],"function":"lower","mayError":false,"volatile":false},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: colliding flows of one statement transform to unpredictable flows", () => {
  assert.equal(
    JSON.stringify(statementGroups(collisionFlows)),
    '[[{"_tag":"DataFlow","assignments":[{"column":"nick","value":{"_tag":"Opaque","reads":[{"column":"full_name","table":{"name":"users"}}]}}],"mayAbort":false,"reads":[],"rows":{"shape":{"_tag":"Opaque"},"sources":[{"name":"users"}]},"sideWrites":[],"statement":0,"target":{"name":"users"},"write":"update"},{"_tag":"DataFlow","assignments":[{"column":"full_name","value":{"_tag":"Opaque","reads":[]}}],"mayAbort":false,"reads":[],"rows":{"shape":{"_tag":"Opaque"},"sources":[{"name":"users"}]},"sideWrites":[],"statement":0,"target":{"name":"users"},"write":"update"}]]',
  );
});

test("legacy: colliding flows compose as unpredictable", () => {
  assert.equal(
    JSON.stringify(together(...collisionFlows)),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Opaque","reads":[{"column":"full_name","table":{"name":"users"}}]},"writers":[{"statement":0}]},{"column":"nick","content":{"_tag":"Opaque","reads":[{"column":"full_name","table":{"name":"users"}},{"column":"nick","table":{"name":"users"}}]},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: a filtered update composes carried content and added rows alike", () => {
  assert.equal(
    JSON.stringify(
      compose(
        insert([
          { column: "full_name", value: literal("A") },
          { column: "nick", value: literal("N") },
        ]),
        update([{ column: "nick", value: column("full_name") }], filtered(isNull(column("id")))),
      ),
    ),
    '[{"added":[{"statement":0,"assignments":[{"column":"full_name","value":{"_tag":"Literal","value":"A"}},{"column":"nick","value":{"_tag":"Case","branches":[{"then":{"_tag":"Literal","value":"A"},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Opaque","reads":[]}}}],"else":{"_tag":"Literal","value":"N"}}}],"rows":{"shape":{"_tag":"Total"},"sources":[]}}],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Case","branches":[{"then":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Column","column":"id","table":{"name":"users"}}}}],"else":{"_tag":"Column","column":"nick","table":{"name":"users"}}},"writers":[{"statement":1}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: disjoint flows of one statement keep each other's values", () => {
  assert.equal(
    JSON.stringify(
      together(
        {
          ...update([{ column: "nick", value: literal("a") }], filtered(isNull(column("nick")))),
          disjointGroup: 0,
        },
        {
          ...update([{ column: "nick", value: column("nick") }], filtered(isNull(column("id")))),
          disjointGroup: 0,
        },
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Case","branches":[{"then":{"_tag":"Column","column":"nick","table":{"name":"users"}},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Column","column":"id","table":{"name":"users"}}}}],"else":{"_tag":"Case","branches":[{"then":{"_tag":"Literal","value":"a"},"when":{"_tag":"IsNull","negated":false,"value":{"_tag":"Column","column":"nick","table":{"name":"users"}}}}],"else":{"_tag":"Column","column":"nick","table":{"name":"users"}}}},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: every flow of one statement reads the state before it", () => {
  assert.equal(
    JSON.stringify(
      together(
        update([{ column: "nick", value: literal("new") }]),
        insert([{ column: "line", value: column("nick") }], log, [users]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Column","column":"id","table":{"name":"users"}},"writers":[]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Literal","value":"new"},"writers":[{"statement":0}]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[{"statement":0,"assignments":[{"column":"line","value":{"_tag":"Column","column":"nick","table":{"name":"users"}}}],"rows":{"shape":{"_tag":"Total"},"sources":[{"name":"users"}]}}],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: an Opaque read at explicit 0 erases from the net output", () => {
  assert.equal(
    JSON.stringify(
      compose(
        update([
          { column: "id", value: { _tag: "Opaque", reads: [{ ...ref("nick"), version: 0 }] } },
        ]),
      ),
    ),
    '[{"added":[],"columns":[{"column":"id","content":{"_tag":"Opaque","reads":[{"column":"nick","table":{"name":"users"}}]},"writers":[{"statement":0}]},{"column":"full_name","content":{"_tag":"Column","column":"full_name","table":{"name":"users"}},"writers":[]},{"column":"nick","content":{"_tag":"Column","column":"nick","table":{"name":"users"}},"writers":[]}],"origin":{"name":"users"},"rows":{"_tag":"Total"},"table":{"name":"users"}},{"added":[],"columns":[{"column":"line","content":{"_tag":"Column","column":"line","table":{"name":"log"}},"writers":[]}],"origin":{"name":"log"},"rows":{"_tag":"Total"},"table":{"name":"log"}}]',
  );
});

test("legacy: superficial equality of absent/0-only flows is unchanged", () => {
  const base = update([
    { column: "full_name", value: column("nick") },
    { column: "nick", value: literal("x") },
  ]);
  const reordered = { ...base, assignments: [...base.assignments].reverse() };
  const explicitZero = update([
    { column: "full_name", value: versioned("nick", 0) },
    { column: "nick", value: literal("x") },
  ]);
  assert.equal(superficiallyEqual(base, reordered), true);
  assert.equal(superficiallyEqual(explicitZero, base), false);
  assert.equal(superficiallyEqual(explicitZero, explicitZero), true);
  assert.equal(
    superficiallyEqual(explicitZero, {
      ...explicitZero,
      assignments: [...explicitZero.assignments].reverse(),
    }),
    true,
  );
});

test("legacy: colliding flows with explicit 0 reads transform to the absent-only bytes", () => {
  const explicitZero = [
    update(
      [{ column: "nick", value: versioned("full_name", 0) }],
      filtered(isNull(versioned("nick", 0))),
    ),
    update([{ column: "full_name", value: literal("x") }]),
  ];
  // Explicit 0 reads the input, so the collision transformation reconstructs the very bytes the
  // absent-only flows produce (pinned above), version key omitted.
  assert.equal(
    JSON.stringify(statementGroups(explicitZero)),
    JSON.stringify(statementGroups(collisionFlows)),
  );
  assert.equal(
    JSON.stringify(together(...explicitZero)),
    JSON.stringify(together(...collisionFlows)),
  );
});
