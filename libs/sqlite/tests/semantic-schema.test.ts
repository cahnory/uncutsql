import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";

const resolveBoth = (sql: string) => {
  const parsed = Effect.runSync(dialect.parse(sql).pipe(Effect.flatMap(dialect.toDatabaseSchema)));
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(parsed))));
  const result = Effect.runSync(dialect.resolveSemanticSchema(parsed));
  assert.deepEqual(Effect.runSync(dialect.resolveSemanticSchema(restored)), result);
  return result;
};

test("the public SQLite resolver combines column facts, keys and foreign-key diagnostics", () => {
  const { diagnostics, schema } = resolveBoth(`
    CREATE TABLE aux.Parent (ID INTEGER PRIMARY KEY, Payload ANY) STRICT;
    CREATE TABLE aux.Child (
      ParentID INT NOT NULL REFERENCES Parent,
      MissingID INT REFERENCES Missing,
      Label TEXT AS (ParentID || '') STORED,
      UNIQUE (ParentID, MissingID)
    ) STRICT;
  `);
  const parentIdentity = { catalog: "aux", name: "parent" };
  const childIdentity = { catalog: "aux", name: "child" };
  const missingIdentity = { catalog: "aux", name: "missing" };
  const [parent, child] = schema.relations;
  assert.equal(schema.relations.length, 2);
  assert.ok(parent?.status === "resolved" && child?.status === "resolved");
  assert.equal(parent.kind, "table");
  assert.equal(parent.name, "Parent");
  assert.deepEqual(parent.identity, parentIdentity);
  assert.deepEqual(parent.keys, [{ columns: ["id"], kind: "primary" }]);
  const [id, payload] = parent.columns;
  assert.deepEqual(id?.identity, { key: "id", table: parentIdentity });
  assert.equal(id?.name, "ID");
  assert.deepEqual(id?.readNullable, { status: "known", value: false });
  assert.deepEqual(id?.identityGeneration, { status: "known", value: "by-default" });
  assert.deepEqual(id?.insert.explicitNull, { status: "known", value: "generates-value" });
  assert.deepEqual(payload?.type.enforcement, { status: "known", value: "unconstrained" });

  assert.deepEqual(child.keys, [{ columns: ["parentid", "missingid"], kind: "unique" }]);
  assert.deepEqual(child.foreignKeys, [
    {
      columns: ["parentid"],
      target: { columns: ["id"], status: "resolved", table: parentIdentity },
    },
    {
      columns: ["missingid"],
      target: { name: "Missing", status: "unresolved", table: missingIdentity },
    },
  ]);
  assert.deepEqual(child.columns[2]?.computed, {
    status: "known",
    value: { storage: { status: "known", value: "stored" } },
  });
  assert.deepEqual(child.columns[2]?.update.allowed, { status: "known", value: false });
  assert.deepEqual(diagnostics, [
    {
      code: "sqlite.foreign-key.missing-target",
      message:
        'Foreign key on ["MissingID"] referencing "aux"."Missing". Declare the parent table in the child table\'s catalog or correct its name.',
      severity: "error",
      subjects: [
        { identity: childIdentity, kind: "relation" },
        { identity: missingIdentity, kind: "relation" },
      ],
    },
  ]);
});

test("the public SQLite resolver reports missing and invalid STRICT types by qualified column", () => {
  const { diagnostics, schema } = resolveBoth(`
    CREATE TABLE main.Data (NoType, Unknown CUSTOM, Sized INTEGER(8));
    CREATE TABLE aux.Data (NoType, Unknown CUSTOM, Sized INTEGER(8), Valid "TEXT") STRICT;
  `);
  const [ordinary, strict] = schema.relations;
  assert.ok(ordinary?.status === "resolved" && strict?.status === "resolved");
  assert.deepEqual(ordinary.columns[0]?.type.enforcement, {
    status: "known",
    value: "unconstrained",
  });
  assert.deepEqual(
    strict.columns.map(({ type }) => type.enforcement),
    [
      { status: "unknown" },
      { status: "unknown" },
      { status: "unknown" },
      { status: "known", value: "enforced" },
    ],
  );
  assert.deepEqual(
    diagnostics.map(({ code, severity, subjects }) => ({ code, severity, subjects })),
    ["notype", "unknown", "sized"].map((key) => ({
      code: "sqlite.strict.invalid-type",
      severity: "error",
      subjects: [{ identity: { key, table: { catalog: "aux", name: "data" } }, kind: "column" }],
    })),
  );
  assert.match(diagnostics[0]!.message, /"aux"\."Data"\."NoType"/);
});

test("the public SQLite resolver retains unsupported views with declared column names when known", () => {
  const { diagnostics, schema } = resolveBoth(`
    CREATE VIEW aux.Report ("Total.Value", Label) AS SELECT 1, 'label';
    CREATE TEMP VIEW Report AS SELECT 1 AS Inferred;
  `);
  const identities = [
    { catalog: "aux", name: "report" },
    { catalog: "temp", name: "report" },
  ];
  assert.deepEqual(schema.relations, [
    {
      columnNames: ["Total.Value", "Label"],
      identity: identities[0],
      kind: "view",
      name: "Report",
      status: "unsupported",
    },
    { identity: identities[1], kind: "view", name: "Report", status: "unsupported" },
  ]);
  assert.deepEqual(
    diagnostics.map(({ code, severity, subjects }) => ({ code, severity, subjects })),
    identities.map((identity) => ({
      code: "sqlite.view.unsupported",
      severity: "warning",
      subjects: [{ identity, kind: "relation" }],
    })),
  );
});
