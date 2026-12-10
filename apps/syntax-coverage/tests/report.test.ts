import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { analyzeCatalog, statusOf } from "../src/analyze.ts";
import type { Catalog } from "../src/catalog.ts";
import { catalogProblems } from "../src/catalog.ts";
import { renderReport } from "../src/render.ts";
import { sqliteFailures } from "../src/sqlite-native.ts";

const cli = new URL("../src/report.ts", import.meta.url).pathname;

const sample: Catalog = {
  dialect: "sqlite",
  engine: "SQLite",
  sections: [
    {
      items: [
        {
          form: "CREATE TABLE",
          probes: ["CREATE TABLE t (a INTEGER);", "CREATE TABLE u (a ANY) STRICT;"],
          reference: "https://sqlite.org/lang_createtable.html",
        },
        {
          form: "ATTACH KEY",
          probes: ["ATTACH ':memory:' AS a KEY 'k';"],
          reference: "https://sqlite.org/lang_attach.html",
        },
        {
          form: "DROP TABLE",
          probes: ["DROP TABLE t;", "ATTACH ':memory:' AS b KEY 'k';"],
          reference: "https://sqlite.org/lang_droptable.html",
          setup: "CREATE TABLE t (a);",
        },
      ],
      title: "Sample | one",
    },
  ],
};

test("a form is covered, partial or missing from its parsed probes", () => {
  assert.equal(statusOf([true, true]), "covered");
  assert.equal(statusOf([true, false]), "partial");
  assert.equal(statusOf([false]), "missing");
  const [section] = analyzeCatalog(sample);
  assert.deepEqual(
    section?.items.map((result) => result.status),
    ["covered", "missing", "partial"],
  );
});

test("catalog mistakes name the form", () => {
  assert.deepEqual(catalogProblems(sample), []);
  const broken: Catalog = {
    ...sample,
    sections: [
      {
        items: [
          { form: "A", probes: [], reference: "r" },
          { form: "A", probes: ["VACUUM;"], reference: "r" },
          { form: "B", probes: [" VACUUM; "], reference: "r" },
        ],
        title: "S",
      },
    ],
  };
  assert.deepEqual(catalogProblems(broken), [
    "no probe in S / A",
    "duplicate form S / A",
    "probe of S / B repeats one of S / A: VACUUM;",
  ]);
});

test("SQLite probes run after their setup, and engine failures name the form", () => {
  assert.deepEqual(sqliteFailures(sample), []);
  const invalid: Catalog = {
    ...sample,
    sections: [
      {
        items: [{ form: "STRICT", probes: ["CREATE TABLE t (a) STRICT;"], reference: "r" }],
        title: "S",
      },
    ],
  };
  assert.deepEqual(sqliteFailures(invalid), [
    "S / STRICT: missing datatype for t.a in CREATE TABLE t (a) STRICT;",
  ]);
});

test("the report counts probes and forms and lists the probes not parsed", () => {
  const report = renderReport(sample, analyzeCatalog(sample), "Checked.", "cmd");
  assert.match(
    report,
    /Coverage: \*\*50\.0%\*\*\. Of 3 forms, 1 are covered, 1 partial and 1 missing; 3 of 5 probes parse\./,
  );
  assert.match(
    report,
    /\| \[Sample \\\| one\]\(#sample--one\) \| 50\.0% \| 3 \| 1 \| 1 \| 1 \| 3 \/ 5 \|/,
  );
  assert.match(
    report,
    /\| \[ATTACH KEY\]\(https:\/\/sqlite\.org\/lang_attach\.html\) \| missing \| 0 \/ 1 \|/,
  );
  assert.match(report, /- DROP TABLE: `ATTACH ':memory:' AS b KEY 'k';`/);
});

test("the committed reports equal the regenerated ones", () => {
  const result = spawnSync(process.execPath, [cli, "--check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
