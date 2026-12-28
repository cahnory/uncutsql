// ADR 0055 Decision 1: the model outcome of each probe, one fixture catalog per outcome.
import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeCatalog } from "../src/analyze.ts";
import type { ModelOutcome, ProbeModel } from "../src/analyze.ts";
import type { Catalog, Item } from "../src/catalog.ts";

const modelsOf = (dialect: Catalog["dialect"], item: Omit<Item, "form" | "reference">) =>
  analyzeCatalog({
    dialect,
    engine: dialect,
    sections: [
      { items: [{ form: "form", reference: "https://example.com", ...item }], title: "S" },
    ],
  })[0]!.items[0]!.model;

const one = (dialect: Catalog["dialect"], probe: string, setup?: string): ProbeModel =>
  modelsOf(dialect, { probes: [probe], ...(setup === undefined ? {} : { setup }) })[0]!;

type Fixture = { code?: string; outcome: ModelOutcome; probe: string; setup?: string };

// One fixture per outcome, plus one per refused-by-design code (ADR 0036 `IgnoredIfNotExists`).
// PostgreSQL has no form that replays as `OpaqueStatement` yet, so it has no such fixture.
const fixtures: Record<Catalog["dialect"], readonly Fixture[]> = {
  mysql: [
    { outcome: "modelled", probe: "CREATE TABLE t (a INT);" },
    { code: "UndeclaredTable", outcome: "defect", probe: "DROP TABLE missing;" },
    {
      outcome: "blocked by setup",
      probe: "CREATE TABLE t (a INT);",
      setup: "SET @cov_setup = 1;",
    },
    { outcome: "not parsed", probe: "SELECT 1;" },
  ],
  postgresql: [
    { code: "UndeclaredTable", outcome: "defect", probe: "DROP TABLE missing;" },
    {
      outcome: "modelled",
      probe: "INSERT INTO t VALUES (1);",
      setup: "CREATE TABLE t (a integer);",
    },
    {
      code: "NotModelledYet",
      outcome: "not modelled yet",
      probe: "DELETE FROM v;",
      setup: "CREATE TEMPORARY VIEW v AS SELECT 1 AS a;",
    },
    { outcome: "not parsed", probe: "THIS IS NOT SQL;" },
    {
      code: "IgnoredIfNotExists",
      outcome: "refused by design",
      probe: "CREATE TABLE IF NOT EXISTS t (a integer);",
      setup: "CREATE TABLE t (a integer, b text);",
    },
  ],
  sqlite: [
    { code: "UndeclaredTable", outcome: "defect", probe: "DROP TABLE missing;" },
    {
      outcome: "modelled",
      probe: "INSERT INTO t VALUES (1);",
      setup: "CREATE TABLE t (a INTEGER);",
    },
    {
      code: "NotModelledYet",
      outcome: "not modelled yet",
      probe: "PRAGMA legacy_alter_table = ON;",
    },
    { outcome: "not parsed", probe: "THIS IS NOT SQL;" },
    {
      code: "OpaqueStatement",
      outcome: "refused by design",
      probe: "PRAGMA writable_schema = ON;",
    },
    {
      code: "IgnoredIfNotExists",
      outcome: "refused by design",
      probe: "CREATE TABLE IF NOT EXISTS t(a);",
      setup: "CREATE TABLE t(a INTEGER, b TEXT);",
    },
  ],
};

const validProbe = (dialect: Catalog["dialect"], value: number) =>
  dialect === "mysql" ? `CREATE TABLE probe_${value} (a INT);` : `SELECT ${value};`;

for (const dialect of Object.keys(fixtures) as Catalog["dialect"][]) {
  for (const { code, outcome, probe, setup } of fixtures[dialect]) {
    test(`${dialect}: ${outcome}${code === undefined ? "" : ` (${code})`}`, () => {
      const model = one(dialect, probe, setup);
      assert.equal(model.outcome, outcome);
      assert.equal(model.code, code);
      assert.equal(outcome === "modelled" || outcome === "not parsed", model.message === undefined);
    });
  }

  test(`${dialect}: a setup statement that fails to replay blocks every probe of the form`, () => {
    const model = modelsOf(dialect, {
      probes: [validProbe(dialect, 1), validProbe(dialect, 2), "THIS IS NOT SQL;"],
      setup: "CREATE TABLE ok (a integer); DROP TABLE missing;",
    });
    assert.deepEqual(
      model.map(({ outcome }) => outcome),
      ["blocked by setup", "blocked by setup", "not parsed"],
    );
    assert.equal(model[0]!.code, "UndeclaredTable");
    assert.equal(model[0]!.setupStatement, 2);
    assert.deepEqual(model[1], model[0]);
  });

  test(`${dialect}: a setup that does not parse blocks every probe of the form`, () => {
    const model = modelsOf(dialect, {
      probes: [validProbe(dialect, 1), validProbe(dialect, 2)],
      setup: "THIS IS NOT SQL;",
    });
    assert.deepEqual(
      model.map(({ outcome }) => outcome),
      ["blocked by setup", "blocked by setup"],
    );
    assert.equal(model[0]!.code, undefined);
    assert.ok(model[0]!.message);
  });

  test(`${dialect}: one failing probe does not change the next`, () => {
    const model = modelsOf(dialect, {
      probes: ["DROP TABLE missing;", validProbe(dialect, 1)],
    });
    assert.deepEqual(
      model.map(({ outcome }) => outcome),
      ["defect", "modelled"],
    );
  });
}

// ADR 0077 Decision 5.1: a `temp` view or trigger that still reads an attached schema at the end of
// its document is refused by design (Decisions 5.3, ADR 0055 Decision 1.2).
const attachedSetup = "ATTACH ':memory:' AS aux; CREATE TABLE aux.x(a);";

test("sqlite: a temp view that reads an attached schema is refused by design at the end of its document", () => {
  const model = modelsOf("sqlite", {
    oneDocument: true,
    probes: ["CREATE VIEW temp.v AS SELECT a FROM aux.x;"],
    setup: attachedSetup,
  })[0]!;
  assert.equal(model.outcome, "refused by design");
  assert.equal(model.code, "DependentObject");
});

test("sqlite: a temp trigger that reads an attached schema is refused by design at the end of its document", () => {
  const model = modelsOf("sqlite", {
    oneDocument: true,
    probes: ["CREATE TEMP TRIGGER tg AFTER INSERT ON t BEGIN SELECT a FROM aux.x; END;"],
    setup: `${attachedSetup} CREATE TABLE t(a);`,
  })[0]!;
  assert.equal(model.outcome, "refused by design");
  assert.equal(model.code, "DependentObject");
});

test("sqlite: another DependentObject, from a dropped column that a view still reads, stays a defect", () => {
  const model = modelsOf("sqlite", {
    probes: ["ALTER TABLE t DROP COLUMN a;"],
    setup: "CREATE TABLE t(a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a FROM t;",
  })[0]!;
  assert.equal(model.outcome, "defect");
  assert.equal(model.code, "DependentObject");
});

test("a form whose setup leaves a transaction open replays setup and probe as one document", () => {
  const open = { probes: ["COMMIT;"], setup: "BEGIN;" };
  assert.deepEqual(modelsOf("sqlite", { ...open, oneDocument: true }), [{ outcome: "modelled" }]);
  assert.equal(modelsOf("sqlite", open)[0]!.code, "UnmatchedTransaction");
});
