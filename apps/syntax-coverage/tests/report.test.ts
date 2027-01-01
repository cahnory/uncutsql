import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { mysqlCatalog } from "../catalogs/mysql/index.ts";
import { analyzeCatalog, statusOf } from "../src/analyze.ts";
import type { ItemResult, ProbeModel } from "../src/analyze.ts";
import type { Catalog, Item } from "../src/catalog.ts";
import { catalogProblems, splitSections } from "../src/catalog.ts";
import { digest, nativeSentence, selectNativeCatalogs } from "../src/native-record.ts";
import { oneDocumentMismatch } from "../src/postgresql-native.ts";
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

test("the assembled MySQL catalog passes catalogProblems", () => {
  assert.deepEqual(catalogProblems(mysqlCatalog), []);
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

const rejecting: Catalog = {
  dialect: "sqlite",
  engine: "SQLite",
  sections: [
    {
      items: [
        {
          form: "DROP TABLE",
          probes: ["DROP TABLE t;"],
          reference: "r",
          // The second one stands for a rule too loose: the dialect parses it.
          rejects: ["DROP TABLE t CASCADE;", "DROP TABLE IF EXISTS t;"],
          setup: "CREATE TABLE t (a);",
        },
      ],
      title: "Loose rules",
    },
  ],
};

test("catalog checks refuse a text repeated across probes and rejection probes", () => {
  assert.deepEqual(catalogProblems(rejecting), []);
  const broken: Catalog = {
    ...sample,
    sections: [
      {
        items: [
          { form: "A", probes: ["VACUUM;"], reference: "r", rejects: ["VACUUM;"] },
          { form: "B", probes: ["ANALYZE;"], reference: "r", rejects: ["VACUUM x y;"] },
          { form: "C", probes: ["VACUUM x y;"], reference: "r" },
        ],
        title: "S",
      },
    ],
  };
  assert.deepEqual(catalogProblems(broken), [
    "rejection probe of S / A repeats one of S / A: VACUUM;",
    "probe of S / C repeats one of S / B: VACUUM x y;",
  ]);
});

test("the SQLite check names a rejection probe the engine prepares, or a failing setup", () => {
  assert.deepEqual(
    sqliteFailures({
      ...rejecting,
      sections: [
        {
          items: [
            { form: "A", probes: ["VACUUM;"], reference: "r", rejects: ["SELECT 1;"] },
            {
              form: "B",
              probes: [],
              reference: "r",
              rejects: ["SELECT FROM;"],
              setup: "DROP TABLE u;",
            },
          ],
          title: "S",
        },
      ],
    }),
    [
      "S / A: the engine accepts the rejection probe in SELECT 1;",
      "S / B: no such table: u in SELECT FROM;",
    ],
  );
});

test("the report counts refused rejection probes and lists those the dialect accepts", () => {
  const results = analyzeCatalog(rejecting);
  assert.deepEqual(results[0]?.items[0]?.refused, [true, false]);
  const report = renderReport(rejecting, results, "Checked.", "cmd");
  assert.match(report, /Coverage: \*\*100\.0%\*\*.*1 of 1 probes parse\./);
  assert.match(
    report,
    /Rejection probes: the dialect refuses 1 of 2\. \*\*1 accepted\*\*, in \[Loose rules\]\(#loose-rules\)\./,
  );
  assert.match(
    report,
    /<summary>Rejection probes accepted<\/summary>\n\n- DROP TABLE: `DROP TABLE IF EXISTS t;`\n\n<\/details>/,
  );

  const clean = renderReport(sample, analyzeCatalog(sample), "Checked.", "cmd");
  assert.match(clean, /Rejection probes: the dialect refuses 0 of 0\.\n/);
  assert.doesNotMatch(clean, /Rejection probes accepted/);
});

test("the split gives contiguous parts of whole sections, balanced by probes", () => {
  const sections = [6, 1, 1, 1, 1, 2].map((probes, index) => ({
    items: [{ form: "F", probes: Array<string>(probes).fill("p"), reference: "r" }],
    title: `${index}`,
  }));
  const titles = (count: number) =>
    splitSections(sections, count).map((part) => part.map((section) => section.title).join(""));
  assert.deepEqual(titles(1), ["012345"]);
  assert.deepEqual(titles(2), ["0", "12345"]);
  for (let count = 1; count <= sections.length; count += 1) {
    const parts = splitSections(sections, count);
    assert.equal(parts.length, count);
    assert.deepEqual(parts.flat(), sections);
    assert.ok(parts.every((part) => part.length > 0));
  }
  assert.deepEqual(splitSections(sections, 8).flat(), sections);
});

test("the committed reports equal the regenerated ones", () => {
  const result = spawnSync(process.execPath, [cli, "--check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("--output writes both reports, and --check names a stale one", () => {
  const output = mkdtempSync(join(tmpdir(), "syntax-coverage-"));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "--output", output, ...args], { encoding: "utf8" });
  const committed = new URL("../../../docs/syntax-coverage/", import.meta.url);
  try {
    const written = run();
    assert.equal(written.status, 0, written.stderr);
    for (const name of ["sqlite.md", "postgresql.md"]) {
      assert.equal(
        readFileSync(join(output, name), "utf8"),
        readFileSync(new URL(name, committed), "utf8"),
      );
    }

    appendFileSync(join(output, "sqlite.md"), "stale\n");
    const checked = run("--check");
    assert.equal(checked.status, 1);
    assert.match(checked.stderr, /sqlite\.md is stale/);
    assert.doesNotMatch(checked.stderr, /postgresql\.md/);
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});

test("the report counts the Modelled share and lists the probes that are not modelled", () => {
  const report = renderReport(sample, analyzeCatalog(sample), "Checked.", "cmd");
  assert.match(
    report,
    /\nModelled: \*\*50\.0%\*\*\. Of 5 probes, 3 are modelled, 0 refused by design, 0 not modelled yet, 0 blocked by setup and 0 defects; 2 do not parse\.\n/,
  );
  assert.match(report, /\nModel defects: none\.\n/);
  assert.match(
    report,
    /\| 50\.0% \| 3 \| 1 \| 1 \| 1 \| 3 \/ 5 \| 50\.0% \| 3 \/ 5 \| 0 \| 0 \| 0 \| 0 \|/,
  );
  assert.match(report, /\| \[CREATE TABLE\]\(.*\) \| covered \| 2 \/ 2 \| modelled \| 2 \/ 2 \|/);
  assert.match(report, /\| \[ATTACH KEY\]\(.*\) \| missing \| 0 \/ 1 \| not modelled \| 0 \/ 1 \|/);
  assert.match(report, /\| \[DROP TABLE\]\(.*\) \| partial \| 1 \/ 2 \| partial \| 1 \/ 2 \|/);

  const [section] = analyzeCatalog(sample);
  const model = (outcome: ProbeModel["outcome"], rest: Partial<ProbeModel> = {}): ProbeModel => ({
    outcome,
    ...rest,
  });
  const forms: ItemResult[] = [
    {
      item: { form: "A", probes: ["p1", "p2"], reference: "r" },
      model: [
        model("defect", { code: "Boom", message: "a | b" }),
        model("not modelled yet", { code: "NotModelledYet", message: "later" }),
      ],
      parsed: [true, true],
      refused: [],
      status: "covered",
    },
    {
      item: { form: "B", probes: ["p3", "p4", "p5"], reference: "r" },
      model: [
        model("blocked by setup", { message: "bad setup", setupStatement: 2 }),
        model("blocked by setup", { message: "unparsed setup" }),
        model("refused by design", { code: "OpaqueStatement", message: "by design" }),
      ],
      parsed: [true, true, true],
      refused: [],
      status: "covered",
    },
  ];
  const sections = [{ items: forms, title: section?.title ?? "S" }];
  const text = renderReport(sample, sections, "Checked.", "cmd");
  assert.match(
    text,
    /Modelled: \*\*16\.7%\*\*\. Of 5 probes, 0 are modelled, 1 refused by design, 1 not modelled yet, 2 blocked by setup and 1 defects; 0 do not parse\./,
  );
  assert.match(text, /Model defects: \*\*1\*\*, in \[Sample \\\| one\]\(#sample--one\)\./);
  assert.match(text, /\| \[A\]\(r\) \| covered \| 2 \/ 2 \| not modelled \| 0 \/ 2 \|/);
  assert.match(text, /\| \[B\]\(r\) \| covered \| 3 \/ 3 \| partial \| 1 \/ 3 \|/);
  assert.match(
    text,
    /<summary>Model defects<\/summary>\n\n- A: `p1` — Boom: a \\\| b\n\n<\/details>/,
  );
  assert.match(
    text,
    /<summary>Probes not modelled yet<\/summary>\n\n- A: `p2` — NotModelledYet: later\n/,
  );
  assert.match(
    text,
    /<summary>Probes blocked by setup<\/summary>\n\n- B: `p3` — setup statement 2: bad setup\n- B: `p4` — unparsed setup\n/,
  );
  assert.match(
    text,
    /<summary>Refused by design<\/summary>\n\n- B: `p5` — OpaqueStatement: by design\n/,
  );
});

test("oneDocument needs a setup and must match the engine", () => {
  const catalogOf = (item: Omit<Item, "form" | "reference">): Catalog => ({
    ...sample,
    sections: [{ items: [{ form: "T", reference: "r", ...item }], title: "S" }],
  });
  assert.deepEqual(catalogProblems(catalogOf({ oneDocument: true, probes: ["COMMIT;"] })), [
    "oneDocument without setup in S / T",
  ]);
  assert.deepEqual(
    sqliteFailures(catalogOf({ oneDocument: true, probes: ["COMMIT;"], setup: "BEGIN;" })),
    [],
  );
  assert.deepEqual(sqliteFailures(catalogOf({ probes: ["COMMIT;"], setup: "BEGIN;" })), [
    "S / T: the setup leaves a transaction open but oneDocument is not set in COMMIT;",
  ]);
  assert.deepEqual(
    sqliteFailures(catalogOf({ oneDocument: true, probes: ["SELECT 1;"], setup: "SELECT 1;" })),
    [
      "S / T: oneDocument is set but the setup leaves no transaction open and no database attached in SELECT 1;",
    ],
  );
});

test("a setup that leaves a database attached needs oneDocument", () => {
  const attach = "ATTACH ':memory:' AS aux;";
  const catalogOf = (item: Omit<Item, "form" | "reference">): Catalog => ({
    ...sample,
    sections: [{ items: [{ form: "T", reference: "r", ...item }], title: "S" }],
  });
  assert.deepEqual(sqliteFailures(catalogOf({ probes: ["SELECT 1;"], setup: attach })), [
    "S / T: the setup leaves a database attached but oneDocument is not set in SELECT 1;",
  ]);
  assert.deepEqual(
    sqliteFailures(catalogOf({ oneDocument: true, probes: ["SELECT 1;"], setup: attach })),
    [],
  );
});

test("the PostgreSQL setup state must match oneDocument for each kind of state", () => {
  assert.equal(oneDocumentMismatch("a transaction open", true), undefined);
  assert.equal(oneDocumentMismatch("a prepared statement open", true), undefined);
  assert.equal(oneDocumentMismatch("a cursor open", true), undefined);
  assert.equal(oneDocumentMismatch(undefined, false), undefined);
  assert.equal(
    oneDocumentMismatch("a prepared statement open", false),
    "the setup leaves a prepared statement open but oneDocument is not set",
  );
  assert.equal(
    oneDocumentMismatch("a cursor open", false),
    "the setup leaves a cursor open but oneDocument is not set",
  );
  assert.equal(
    oneDocumentMismatch(undefined, true),
    "oneDocument is set but the setup leaves no transaction, prepared statement or cursor open",
  );
});

test("ownServer is MySQL-only and incompatible with skipNative", () => {
  const catalogOf = (dialect: Catalog["dialect"], item: Partial<Item> = {}): Catalog => ({
    ...sample,
    dialect,
    engine: dialect,
    sections: [
      { items: [{ form: "A", probes: ["SELECT 1;"], reference: "r", ...item }], title: "S" },
    ],
  });
  assert.deepEqual(catalogProblems(catalogOf("mysql", { ownServer: "reason" })), []);
  assert.deepEqual(
    catalogProblems(catalogOf("mysql", { ownServer: "reason", skipNative: "reason" })),
    ["ownServer with skipNative in S / A"],
  );
  for (const dialect of ["sqlite", "postgresql"] as const) {
    assert.deepEqual(catalogProblems(catalogOf(dialect, { ownServer: "reason" })), [
      "ownServer outside the MySQL catalog in S / A",
    ]);
  }
});

test("native records have one digest and sentence per server engine", () => {
  const mysql: Catalog = { ...sample, dialect: "mysql", engine: "MySQL 8.4" };
  const postgresql: Catalog = { ...sample, dialect: "postgresql", engine: "PostgreSQL" };
  const command = "pnpm coverage:syntax";
  assert.equal(digest(mysql), digest({ ...mysql }));
  assert.notEqual(digest(mysql), digest({ ...mysql, engine: "MySQL 9" }));
  assert.equal(
    nativeSentence(mysql, { digest: digest(mysql), server: "8.4.13.1" }, command),
    "The probes were checked on MySQL 8.4.13.1.",
  );
  assert.equal(
    nativeSentence(mysql, undefined, command),
    "The probes changed since the last check on MySQL: run `pnpm coverage:syntax --native`.",
  );
  assert.equal(
    nativeSentence(postgresql, { digest: digest(postgresql), server: "18.7" }, command),
    "The probes were checked on PostgreSQL 18.7.",
  );
  assert.equal(
    nativeSentence(sample, undefined, command),
    "Every report run checks the probes on node:sqlite.",
  );
});

test("--dialect selects only registered server catalogs", () => {
  const mysql: Catalog = { ...sample, dialect: "mysql", engine: "MySQL 8.4" };
  const postgresql: Catalog = { ...sample, dialect: "postgresql", engine: "PostgreSQL" };
  const catalogs = [sample, postgresql, mysql];
  assert.deepEqual(selectNativeCatalogs(catalogs, undefined), {
    catalogs: [postgresql, mysql],
  });
  assert.deepEqual(selectNativeCatalogs(catalogs, "mysql"), { catalogs: [mysql] });
  assert.deepEqual(selectNativeCatalogs(catalogs, "postgresql"), { catalogs: [postgresql] });
  assert.deepEqual(selectNativeCatalogs(catalogs, "sqlite"), {
    error: "--dialect sqlite is not a server catalog",
  });
  assert.deepEqual(selectNativeCatalogs(catalogs, "oracle"), { error: 'unknown dialect "oracle"' });
  assert.deepEqual(selectNativeCatalogs([sample, postgresql], "mysql"), {
    error: "no mysql catalog is registered for --native",
  });
});
