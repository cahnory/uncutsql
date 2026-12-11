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

type Fixture = { probe: string; setup?: string };

// PostgreSQL has no form that replays as `OpaqueStatement` yet, so it has no fixture for it.
const outcomes: Record<
  Catalog["dialect"],
  Partial<Record<Exclude<ModelOutcome, "blocked by setup">, Fixture>>
> = {
  postgresql: {
    defect: { probe: "DROP TABLE missing;" },
    modelled: { probe: "INSERT INTO t VALUES (1);", setup: "CREATE TABLE t (a integer);" },
    "not modelled yet": {
      probe: "DELETE FROM t WHERE CURRENT OF c;",
      setup: "CREATE TABLE t (a integer);",
    },
    "not parsed": { probe: "THIS IS NOT SQL;" },
  },
  sqlite: {
    defect: { probe: "DROP TABLE missing;" },
    modelled: { probe: "INSERT INTO t VALUES (1);", setup: "CREATE TABLE t (a INTEGER);" },
    "not modelled yet": { probe: "ATTACH ':memory:' AS a;" },
    "not parsed": { probe: "THIS IS NOT SQL;" },
    "refused by design": { probe: "PRAGMA writable_schema = ON;" },
  },
};

const codes: Partial<Record<ModelOutcome, string>> = {
  defect: "UndeclaredTable",
  "not modelled yet": "NotModelledYet",
  "refused by design": "OpaqueStatement",
};

for (const dialect of ["sqlite", "postgresql"] as const) {
  for (const [outcome, { probe, setup }] of Object.entries(outcomes[dialect]) as [
    ModelOutcome,
    Fixture,
  ][]) {
    test(`${dialect}: ${outcome}`, () => {
      const model = one(dialect, probe, setup);
      assert.equal(model.outcome, outcome);
      assert.equal(model.code, codes[outcome]);
      assert.equal(outcome === "modelled" || outcome === "not parsed", model.message === undefined);
    });
  }

  test(`${dialect}: a setup statement that fails to replay blocks every probe of the form`, () => {
    const model = modelsOf(dialect, {
      probes: ["SELECT 1;", "SELECT 2;", "THIS IS NOT SQL;"],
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
      probes: ["SELECT 1;", "SELECT 2;"],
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
      probes: ["DROP TABLE missing;", "SELECT 1;"],
    });
    assert.deepEqual(
      model.map(({ outcome }) => outcome),
      ["defect", "modelled"],
    );
  });
}
