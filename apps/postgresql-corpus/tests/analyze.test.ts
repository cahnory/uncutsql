import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { analyzeEntry, modelForms } from "../src/analyze.ts";
import type { CorpusEntry } from "../src/manifest.ts";
import { loadCorpus } from "../src/manifest.ts";

const fixtures = join(import.meta.dirname, "fixtures");

const entry: CorpusEntry = {
  files: [],
  id: "inline",
  kind: "ddl",
  license: "MIT",
  licenseFile: "LICENSE",
  origin: "other",
  postgresVersion: "unspecified",
  revision: "fixture",
  source: "https://example.invalid",
};
const analyze = (text: string) => analyzeEntry({ entry, files: [{ path: "s.sql", text }] });

test("accepts a schema whose whole document parses and models", () => {
  const [accepted] = Effect.runSync(loadCorpus(join(fixtures, "corpus"))).filter(
    (item) => item.entry.id === "accepted",
  );
  const analysis = analyzeEntry(accepted!);
  assert.equal(analysis.accepted, true);
  assert.equal(analysis.statements, 2);
  assert.deepEqual(analysis.rejections, []);
});

test("records parse rejections with their form, category and location", () => {
  const [dump] = Effect.runSync(loadCorpus(join(fixtures, "corpus"))).filter(
    (item) => item.entry.id === "dump",
  );
  const analysis = analyzeEntry(dump!);
  assert.equal(analysis.accepted, false);
  assert.equal(analysis.statements, 10);
  // The out-of-line `ALTER TABLE … ADD CONSTRAINT` of the fixture is accepted.
  assert.equal(analysis.rejectedStatements, 5);
  assert.deepEqual(
    analysis.rejections.filter((item) => item.stage === "parse").map((item) => item.location),
    [
      "dump/01-header.sql:5:1",
      "dump/01-header.sql:7:1",
      "dump/01-header.sql:8:1",
      "dump/02-objects.sql:10:1",
      "dump/02-objects.sql:24:1",
    ],
  );
  assert.ok(
    analysis.rejections.some(
      (item) => item.stage === "model" && item.form === "model: NotModelledYet",
    ),
  );
  assert.deepEqual(
    analysis.rejections.filter((item) => item.category === "environment").map((item) => item.form),
    ["psql meta-command", "SET", "SET", "ALTER FUNCTION … OWNER TO", "psql meta-command"],
  );
});

test("names the unsupported clause from the dialect message", () => {
  const analysis = analyze("CREATE TABLE a.b.c (id integer);\n");
  assert.deepEqual(
    analysis.rejections.map(({ form, stage }) => [form, stage]),
    [["three-part name", "parse"]],
  );
});

test("records model failures by diagnostic code on the statements that parsed", () => {
  const analysis = analyze(
    "CREATE TABLE t (id integer);\nCREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;\nCREATE TABLE t (id integer);\n",
  );
  assert.equal(analysis.accepted, false);
  assert.deepEqual(
    analysis.rejections.map(({ category, form, stage }) => [category, form, stage]),
    [["schema", "model: RelationNameCollision", "model"]],
  );
  assert.deepEqual(modelForms({ _tag: "SomeError" }), ["model: SomeError"]);
  assert.deepEqual(modelForms(new Error("boom")), ["model: defect"]);
});
