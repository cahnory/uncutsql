import assert from "node:assert/strict";
import { test } from "node:test";

import type { EntryAnalysis, Rejection } from "../src/analyze.ts";
import type { CorpusKind } from "../src/manifest.ts";
import { rankForms, renderReport } from "../src/render.ts";

const schema = (form: string): Rejection => ({ category: "schema", form, stage: "parse" });
const analysis = (
  id: string,
  kind: CorpusKind,
  rejections: readonly Rejection[],
): EntryAnalysis => ({
  accepted: rejections.length === 0,
  entry: {
    files: [],
    id,
    kind,
    license: "MIT",
    licenseFile: "LICENSE",
    origin: "other",
    postgresVersion: "unspecified",
    revision: "r",
    source: "https://example.invalid",
  },
  rejectedStatements: rejections.length,
  rejections,
  statements: 3,
});

test("ranks forms by schemas blocked, then occurrences, then name", () => {
  const analyses = [
    analysis("a", "ddl", [schema("many"), schema("many"), schema("many"), schema("wide")]),
    analysis("b", "ddl", [schema("wide"), schema("beta"), schema("alpha")]),
    analysis("c", "pg_dump", [
      { category: "environment", form: "SET", stage: "parse" },
      schema("wide"),
    ]),
  ];
  assert.deepEqual(rankForms(analyses, "schema"), [
    { form: "wide", occurrences: 3, schemas: 3 },
    { form: "many", occurrences: 3, schemas: 1 },
    { form: "alpha", occurrences: 1, schemas: 1 },
    { form: "beta", occurrences: 1, schemas: 1 },
  ]);
  assert.deepEqual(rankForms(analyses, "environment"), [
    { form: "SET", occurrences: 1, schemas: 1 },
  ]);
});

test("renders the same report regardless of input order, with environment forms apart", () => {
  const analyses = [
    analysis("b", "pg_dump", [{ category: "environment", form: "SET", stage: "parse" }]),
    analysis("a", "ddl", []),
  ];
  const report = renderReport(analyses);
  assert.equal(renderReport([...analyses].reverse()), report);
  assert.match(report, /## Environment forms\n\n.*\n\n\| Rank \| Form +\|.*\n.*\n\| 1 +\| `SET` /);
  assert.match(report, /\| ddl +\| 1 +\| 1 +\| 100\.0% \|/);
  assert.match(report, /\| overall +\| 2 +\| 1 +\| 50\.0% +\|/);
  assert.doesNotMatch(report, /\d{4}-\d{2}-\d{2}|\/Users\/|[A-Z]:\\/);
});

test("counts extract statuses per kind and shows them per schema", () => {
  const extracted = (id: string, status: "fails" | "omissions" | "round-trips") => {
    const item = analysis(id, "pg_dump", []);
    return { ...item, entry: { ...item.entry, extract: { server: "18.7", status } } };
  };
  const report = renderReport([
    extracted("a", "round-trips"),
    extracted("b", "omissions"),
    extracted("c", "omissions"),
    extracted("d", "fails"),
    analysis("e", "ddl", []),
  ]);
  assert.match(report, /Extract round-trips \| Extract omissions \|/);
  assert.match(report, /\| pg_dump +\| 4 +\| 4 +\| 100\.0% +\| 1 +\| 2 +\|/);
  assert.match(report, /\| ddl +\| 1 +\| 1 +\| 100\.0% +\| 0 +\| 0 +\|/);
  assert.match(report, /\| Native +\| Extract +\|/);
  assert.match(report, /\| not checked \| fails on 18\.7 +\|/);
});
