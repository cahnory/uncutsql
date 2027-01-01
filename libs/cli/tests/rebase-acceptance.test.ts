import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";

import type { DataFlow } from "@uncutsql/core";

import { carriedFile, overlappedStatements, statementId } from "../src/rebase-carried.ts";
import type { CarriedSide } from "../src/rebase-carried.ts";
import {
  analyses,
  answerCarried,
  answerRegenerated,
  b,
  dataMigration,
  e,
  editCommitted,
  filterCopy,
  guarded,
  occurrences,
  overlaps,
  project,
  regenerate,
  structuralCases,
  verified,
} from "./rebase-fixtures.ts";

// ADR 0050 encoding i (7): a carried conversion of a column answered `migrate`.
describe("postgresql: a carried conversion under a migrate answer", () => {
  const conversion = 'ALTER TABLE "public"."t" ALTER COLUMN "x" TYPE bigint USING x * 2;';
  const table = (columns: string) => `CREATE TABLE t (${columns});`;

  /**
   * The branch converts x with its own expression. The target turns x numeric, from which the
   * change of x is asked about, and the branch is rebased onto `schema`.
   */
  const converted = (
    t: TestContext,
    {
      added = [b],
      rest = "",
      schema,
      x = "",
    }: { added?: readonly string[]; rest?: string; schema?: string; x?: string } = {},
  ) => {
    const f = project(t, "postgresql");
    const of = (type: string) => table(`id integer, x ${type}${x}${rest}`);
    f.generate("migrations", [of("integer")]);
    f.fork();
    f.generate("target", [of("numeric"), ...added]);
    f.generate("migrations", [of("bigint")]);
    editCommitted(f, (up) => up.replace(/^ALTER TABLE .*TYPE bigint[^;]*;$/im, conversion));
    f.writeSchema(schema ?? of("bigint"), ...added, e);
    const apply = regenerate(f, "000002.up.sql");
    answerRegenerated(f, { action: "migrate" });
    return { apply, f };
  };

  const answerOverlap = (f: ReturnType<typeof project>, action: string) => {
    const [decision, ...others] = overlaps(f);
    assert.deepEqual(others, []);
    assert.match(
      decision.message,
      /edits the conversion of public\.t\.x, which the regenerated migration converts too/,
    );
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    for (const item of document.decisions) {
      if (item.code === "Overlap") {
        item.resolution = { action };
      }
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  };

  for (const [name, options] of [
    ["the last column", {}],
    ["an unrelated target change", { added: [b, "CREATE TABLE u (k integer);"] }],
    // The columns after x are re-created with it.
    ["a column before others", { rest: ", y text, z integer" }],
    ["a NOT NULL column", { rest: ", y text NOT NULL", x: " NOT NULL" }],
    ["a default and a constraint", { rest: ", y text, UNIQUE (x)", x: " DEFAULT 1" }],
    ["an index", { rest: ", y text); CREATE INDEX t_x ON t (x" }],
    ["a later identity column", { rest: ", n integer GENERATED ALWAYS AS IDENTITY" }],
    ["a later serial column", { rest: ", n serial" }],
  ] as const) {
    test(`keep_carried replaces the group and down converts back, ${name}`, (t) => {
      const { apply, f } = converted(t, options);
      answerOverlap(f, "keep_carried");
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      const up = f.read("migrations", "000003.up.sql");
      assert.equal(occurrences(up, "USING x * 2"), 1, up);
      // No statement of the group is left; its comments are.
      const statements = (sql: string) => sql.replaceAll(/^--.*$/gm, "");
      assert.doesNotMatch(statements(up), /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
      const down = f.read("migrations", "000003.down.sql");
      assert.match(down, /ALTER COLUMN "?x"? [^;]*TYPE numeric/i);
      assert.doesNotMatch(statements(down), /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
      assert.doesNotMatch(down, /"migrate"/);
      verified(f);
    });
  }

  test("keep_regenerated drops the carried conversion, which leaves the fill to write", (t) => {
    const { apply, f } = converted(t);
    answerOverlap(f, "keep_regenerated");
    f.refusesWith(
      apply,
      /drops public\.t\.x \(answered migrate\), but no surviving column's content reads it/,
      /Nothing was written/,
    );
  });

  for (const [name, schema, changed] of [
    ["an added column", table("id integer, x bigint, n integer"), "public\\.t\\.n"],
    ["another retyped column", table("id bigint, x bigint"), "public\\.t\\.id"],
    ["a new NOT NULL", table("id integer, x bigint NOT NULL"), "public\\.t\\.x"],
  ] as const) {
    test(`another change of the table is refused: ${name}`, (t) => {
      const { apply, f } = converted(t, { schema });
      // Other columns' own questions are answered first.
      const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
      for (const item of document.migration.decisions) {
        item.resolution = { action: "migrate" };
      }
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      f.refusesWith(
        apply,
        new RegExp(
          `migrations/000002\\.up\\.sql statement \\d+: the regenerated migration's statements for the conversion of public\\.t\\.x also change ${changed}; rewrite the conversion as a fill\\nNothing was written\\.`,
        ),
      );
    });
  }

  /** Replaces the expand and contract of a `migrate` draft file with the author's conversion. */
  const convertDraft = (f: ReturnType<typeof project>, name: string, statement: string) => {
    const draft = f.read("migrations", name);
    const edited = draft
      .replace(/^ALTER TABLE [^;]*(RENAME COLUMN|ADD COLUMN|DROP COLUMN)[^;]*;\n/gm, "")
      .replace(/COMMIT;|$/, (end) => `${statement}\n${end}`);
    writeFileSync(f.path("migrations", name), edited);
  };

  /** Drafts the change of x to bigint, answered `migrate`, with the other tables `schema`. */
  const migrateDraft = (f: ReturnType<typeof project>, ...schema: string[]) => {
    f.writeSchema(table("id integer, x bigint"), ...schema);
    const generate = ["generate", "schema.sql", "migrations"];
    assert.equal(f.run(...generate, "--write-decisions=review.json").status, 0);
    const review = JSON.parse(f.read(".", "review.json"));
    review.decisions[0].resolution = { action: "migrate" };
    writeFileSync(f.path("review.json"), JSON.stringify(review));
    const drafted = f.run(...generate, "--draft", "--decisions", "review.json");
    assert.equal(drafted.status, 0, drafted.stderr);
  };

  for (const down of ["keep_carried", "keep_regenerated"] as const) {
    test(`a finalized conversion of down is matched to the plain one, ${down}`, (t) => {
      const f = project(t, "postgresql");
      // bigint may not fit back into double precision, so down is answered `migrate` too.
      const before = table("id integer, x double precision");
      f.generate("migrations", [before]);
      f.fork();
      f.generate("target", [before, b]);
      migrateDraft(f);
      convertDraft(f, "draft.up.sql", conversion);
      convertDraft(
        f,
        "draft.down.sql",
        'ALTER TABLE "public"."t" ALTER COLUMN "x" TYPE double precision USING x / 2;',
      );
      const finalized = f.run("finalize", "migrations");
      assert.equal(finalized.status, 0, finalized.stderr);
      f.writeSchema(table("id integer, x bigint"), b, e);
      const apply = regenerate(f, "000002.up.sql");
      answerRegenerated(f, { action: "migrate" });
      const asked = overlaps(f);
      assert.equal(asked.length, 2);
      const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
      for (const item of document.decisions) {
        if (item.code === "Overlap") {
          item.resolution = { action: item.id.includes("/down/") ? down : "keep_carried" };
        }
      }
      writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
      if (down === "keep_carried") {
        // Down's line no longer answers x `migrate`, so its usual checks refuse the expression.
        f.refusesWith(apply, /000003\.down\.sql: statement \d+ changes public\.t\.x/);
        return;
      }
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      // The plain conversion is guarded, and down's line says so.
      const written = f.read("migrations", "000003.down.sql");
      assert.doesNotMatch(written, /USING x \/ 2|"migrate"/);
      assert.match(written, /__uncutsql_drop_guard/);
      assert.match(written, /"action":"guard"/);
      verified(f);
    });
  }

  test("a stale draft refuses finalize with the overlap question", (t) => {
    const f = project(t, "postgresql");
    const before = table("id integer, x numeric");
    const log = "CREATE TABLE log (id integer);";
    const after = table("id integer, x bigint");
    f.generate("migrations", [before, log]);
    f.fork();
    f.generate("target", [before, log, b]);
    migrateDraft(f, log);
    // The author converts in place of the expand and contract, and writes a data statement.
    convertDraft(f, "draft.up.sql", conversion);
    const draft = f.read("migrations", "draft.up.sql");
    writeFileSync(
      f.path("migrations", "draft.up.sql"),
      draft.replace("-- Fill: write the data step here.", "INSERT INTO log (id) VALUES (1);"),
    );
    for (const name of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
      cpSync(f.path("target", name), f.path("migrations", name));
    }
    f.writeSchema(after, log, b);
    f.refusesWith(
      () => f.run("finalize", "migrations"),
      /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql edits the conversion of public\.t\.x, which the regenerated migration converts too/,
    );
  });
});

test("sqlite: two carried statements cannot both replace one step", (t) => {
  const f = project(t, "sqlite");
  const { before } = structuralCases.sqlite;
  const first = "CREATE TABLE t (id integer, x integer NOT NULL);";
  const second = "CREATE TABLE t (id integer NOT NULL, x integer NOT NULL);";
  f.generate("migrations", [before]);
  f.fork();
  f.generate("target", [before, b]);
  dataMigration(f, [first], { up: filterCopy });
  dataMigration(f, [second], { up: filterCopy });
  f.writeSchema(second, b, e);
  const apply = regenerate(f, "000002.up.sql");
  assert.equal(f.rebase("--merge-decisions").status, 0);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  for (const item of document.decisions) {
    if (item.code === "Overlap") {
      item.resolution = { action: "keep_carried" };
    }
  }
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  f.refusesWith(apply, /another carried statement already replaces the rebuild copy of main\.t/);
});

// The generators write data only in rebuild copies, into a temporary table no authored statement
// names, so no rebase produces a fill statement that overlaps one: only the mechanics are tested.
test("a fill statement overlapping a regenerated one replaces it when kept", () => {
  const flow = (statement: number, table: string, write: "insert" | "none" = "insert") =>
    ({
      _tag: "DataFlow",
      assignments: [{ column: "id" }],
      reads: [],
      sideWrites: [],
      statement,
      target: { name: table },
      write,
    }) as unknown as DataFlow;
  const statement = {
    at: undefined,
    data: true,
    findings: [],
    flows: [flow(0, "t")],
    index: 4,
    key: "k.1",
    number: 5,
    structural: undefined,
  };
  assert.deepEqual(
    overlappedStatements([flow(1, "other"), flow(2, "t"), flow(3, "t", "none")], statement),
    [2],
  );
  const side: CarriedSide = {
    answers: [],
    file: "up",
    from: "000002.up.sql",
    migration: "000002.up.sql",
    sha256: "s",
    source: "source",
    statements: [statement],
  };
  const placement = { inPlace: new Map(), overlapped: new Map([[statementId(side, "k.1"), [2]]]) };
  assert.deepEqual(carriedFile([side], "up", placement), {
    inPlace: [],
    removed: [2],
    sources: [{ source: "source", statements: [4] }],
  });
  assert.deepEqual(carriedFile([side], "up", placement, () => false).removed, []);
});

describe("ADR 0050 Decision 7 acceptance", () => {
  const step = "UPDATE t SET n = x;";
  const copies = /INSERT [^;]*INTO "?main"?\."?__uncutsql_rebuild[^;]*;/g;
  const parent = ["CREATE TABLE t (id integer, x integer);", "CREATE TABLE u (k integer);"];
  const [, u] = parent as [string, string];
  const added = (columns: string, options = "") =>
    `CREATE TABLE t (${columns}, CHECK (id > 0))${options};`;

  /**
   * The branch moves x into a new column n with a fill, and a CHECK makes SQLite rebuild t. The
   * target, after the fork, changes the schema to `target`; the branch is rebased onto `schema`.
   */
  const branch = (
    t: TestContext,
    target: string[],
    schema: string[],
    {
      before = parent,
      drafted = [added("id integer, n integer"), u],
      edit = (draft: string) => draft,
    } = {},
  ) => {
    const f = project(t, "sqlite");
    f.generate("migrations", before);
    f.fork();
    guarded(f, "target", target);
    dataMigration(
      f,
      drafted,
      { up: (draft) => edit(draft.replace("-- Fill: write the data step here.", step)) },
      { removal: { action: "migrate" } },
    );
    const prepare = (removal: "drop" | "migrate" = "migrate") => {
      f.writeSchema(...schema);
      const apply = regenerate(f, "000002.up.sql");
      answerRegenerated(f, { action: removal });
      return apply;
    };
    return { ...f, prepare };
  };

  /** Writes the rebased migration, which holds the fill and one rebuild copy, once each. */
  const written = (f: ReturnType<typeof project>, apply: ReturnType<typeof regenerate>) => {
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    const up = f.read("migrations", "000003.up.sql");
    assert.equal(occurrences(up, step), 1, up);
    assert.equal(up.match(copies)?.length, 1, up);
    assert.ok(up.indexOf(step) < up.search(copies), up);
    verified(f);
    return up.match(copies)![0];
  };

  /** Applies the rebased chain to a database holding rows, and reads t. */
  const applied = (f: ReturnType<typeof project>, insert: string) => {
    const db = new DatabaseSync(":memory:");
    db.exec(f.read("migrations", "000001.up.sql"));
    db.exec(insert);
    db.exec(f.read("migrations", "000002.up.sql"));
    db.exec(f.read("migrations", "000003.up.sql"));
    const rows = db
      .prepare("SELECT * FROM t ORDER BY id")
      .all()
      .map((row) => ({ ...row }));
    db.close();
    return rows;
  };

  const widened = ["CREATE TABLE t (id integer, x integer, y text);", u];
  const rebasedWidened = [added("id integer, y text, n integer"), u];
  const rows = "INSERT INTO t (id, x) VALUES (1, 2), (2, 3);";
  const moved = [
    { id: 1, n: 2, y: null },
    { id: 2, n: 3, y: null },
  ];

  const superficial = (up: string) =>
    up.replace(
      copies,
      'INSERT OR ROLLBACK INTO main.__uncutsql_rebuild\n  (n, id, "rowid")\nSELECT   n,\n  id, "rowid"\nFROM main.t;',
    );

  for (const [name, edit] of [
    ["as generated", undefined],
    ["reworded superficially", superficial],
  ] as const) {
    test(`sqlite: the fill and a rebuild copy ${name} are each written once`, (t) => {
      const f = branch(t, widened, rebasedWidened);
      if (edit) {
        editCommitted(f, edit);
      }
      const apply = f.prepare();
      const asked = JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions;
      assert.deepEqual(
        asked.map((item: { code: string }) => item.code),
        ["FinalCheck"],
      );
      // The regenerated copy has the target's column and not the one the branch removes.
      assert.match(written(f, apply), /\("rowid", "id", "y", "n"\) SELECT "rowid", "id", "y", "n"/);
      assert.deepEqual(applied(f, rows), moved);
    });
  }

  /** Answers every overlap question about the rebuild copy, which was asked first. */
  const answerOverlaps = (
    f: ReturnType<typeof project>,
    apply: ReturnType<typeof regenerate>,
    action: "keep_carried" | "keep_regenerated",
  ) => {
    const asked = overlaps(f);
    assert.ok(asked.some((item: { id: string }) => item.id.includes("/up/")));
    f.refusesWith(apply, /000002\.up\.sql statement \d+: the decision is pending/);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    for (const item of document.decisions) {
      if (item.code === "Overlap") {
        item.resolution = { action };
      }
    }
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  };
  // The target only adds a table; e, new in the schema sources, makes rebase ask to regenerate.
  const unchanged = [added("id integer, n integer"), u];
  const values = "INSERT INTO t VALUES (1, 2), (2, 3); INSERT INTO u VALUES (2);";
  const all = [
    { id: 1, n: 2 },
    { id: 2, n: 3 },
  ];

  for (const action of ["keep_carried", "keep_regenerated"] as const) {
    test(`sqlite: a filter added to the rebuild copy is asked, ${action}`, (t) => {
      const f = branch(t, [...parent, b], [...unchanged, b, e], {
        edit: (draft) => draft.replace(copies, (copy) => copy.replace(/;$/, ' WHERE "id" > 1;')),
      });
      const apply = f.prepare();
      answerOverlaps(f, apply, action);
      const copy = written(f, apply);
      assert.equal(copy.includes('WHERE "id" > 1'), action === "keep_carried", copy);
      assert.deepEqual(applied(f, values), action === "keep_carried" ? all.slice(1) : all);
    });

    // finalize takes no joined rebuild copy, so the committed file is edited.
    test(`sqlite: a join added to the rebuild copy is asked, ${action}`, (t) => {
      const f = branch(t, [...parent, b], [...unchanged, b, e]);
      editCommitted(f, (up) =>
        up.replace(
          copies,
          'INSERT OR ROLLBACK INTO "main"."__uncutsql_rebuild" ("rowid", "id", "n") SELECT "t"."rowid", "t"."id", "t"."n" FROM "main"."t" JOIN "main"."u" ON "u"."k" = "t"."id";',
        ),
      );
      const apply = f.prepare();
      answerOverlaps(f, apply, action);
      if (action === "keep_carried") {
        // Carried, it is checked as finalize checks it, and refused.
        f.refusesWith(apply, /Nothing was written/);
        return;
      }
      assert.doesNotMatch(written(f, apply), /JOIN/);
      assert.deepEqual(applied(f, values), all);
    });
  }

  const strict = (x: string) => [`CREATE TABLE t (id integer, x ${x} NOT NULL) STRICT;`, u];
  const retypes = [
    {
      before: parent,
      drafted: [added("id integer, n integer"), u],
      from: "integer",
      target: ["CREATE TABLE t (id integer, x real);", u],
      to: "real",
    },
    {
      before: strict("integer"),
      drafted: [added("id integer, n integer", " STRICT"), u],
      from: "integer",
      target: strict("blob"),
      to: "blob",
    },
  ];
  for (const { before, drafted, from, target, to } of retypes) {
    for (const action of ["keep", "skip"] as const) {
      test(`sqlite: a retype to ${to} of the column the fill reads is asked, ${action}`, (t) => {
        const f = branch(t, target, [...drafted, e], { before, drafted });
        // Without the fill nothing keeps what x holds, so skip needs the removal accepted.
        const apply = f.prepare(action === "keep" ? "migrate" : "drop");
        answerCarried(f, { action: "pending" });
        const [decision, ...others] = analyses(f);
        assert.deepEqual(others, []);
        assert.match(
          decision.message,
          new RegExp(`retyped main\\.t\\.x from ${from} to ${to}`, "i"),
        );
        f.refusesWith(apply, /the decision is pending/);
        answerCarried(f, { action });
        const result = apply();
        assert.equal(result.status, 0, result.stderr);
        const up = f.read("migrations", "000003.up.sql");
        assert.equal(occurrences(up, step), action === "keep" ? 1 : 0, up);
        assert.equal(up.match(copies)?.length, 1, up);
        // Without a carried statement there is no split, and the rebuild creates n empty.
        const columns = action === "keep" ? '"rowid", "id", "n"' : '"rowid", "id"';
        assert.ok(up.match(copies)![0].includes(`(${columns}) SELECT ${columns} FROM`), up);
        verified(f);
        // STRICT takes no row through the target's own retype to blob.
        if (to === "real") {
          assert.deepEqual(
            applied(f, values),
            action === "keep"
              ? all
              : [
                  { id: 1, n: null },
                  { id: 2, n: null },
                ],
          );
        }
      });
    }
  }
});

// ADR 0050 encoding e, "Retyped columns", on an assignment conversion.
for (const dialect of ["postgresql", "mysql"] as const) {
  for (const action of ["keep", "skip"] as const) {
    test(`${dialect}: a retype of a column a carried fill only reads is asked, ${action}`, (t) => {
      const f = project(t, dialect);
      const step = "UPDATE t SET n = x;";
      const branch = "CREATE TABLE t (id integer, x integer, n integer);";
      f.generate("migrations", ["CREATE TABLE t (id integer, x integer);"]);
      f.fork();
      guarded(f, "target", ["CREATE TABLE t (id integer, x smallint);"]);
      dataMigration(f, [branch], { up: step });
      f.writeSchema("CREATE TABLE t (id integer, x smallint, n integer);", e);
      const apply = regenerate(f, "000002.up.sql");
      answerCarried(f, { action: "pending" });
      const retype = dialect === "mysql" ? "t\\.x from int" : "public\\.t\\.x from integer";
      assert.match(analyses(f)[0].message, new RegExp(`retyped ${retype} to smallint`, "i"));
      answerCarried(f, { action });
      const result = apply();
      assert.equal(result.status, 0, result.stderr);
      const up = f.read("migrations", "000003.up.sql");
      assert.equal(occurrences(up, step), action === "keep" ? 1 : 0, up);
      verified(f);
    });
  }
}

// ADR 0050 encoding i (7) on MySQL: an authored MODIFY under a `migrate` answer.
describe("mysql: a carried conversion under a migrate answer", () => {
  const conversion = "ALTER TABLE `t` MODIFY COLUMN `x` bigint;";
  const table = (columns: string) => `CREATE TABLE t (${columns});`;

  /** Replaces the expand and contract of a `migrate` draft file with the author's conversion. */
  const convertDraft = (f: ReturnType<typeof project>, name: string, statement: string) => {
    const draft = f.read("migrations", name);
    const edited = draft
      .replace(/^ALTER TABLE [^;]*(RENAME COLUMN|ADD COLUMN|DROP COLUMN)[^;]*;\n?/gm, "")
      .replace(/$/, `\n${statement}\n`);
    writeFileSync(f.path("migrations", name), edited);
  };

  const migrateDraft = (f: ReturnType<typeof project>, ...schema: string[]) => {
    f.writeSchema(table("id integer, x bigint"), ...schema);
    const generate = ["generate", "schema.sql", "migrations"];
    assert.equal(f.run(...generate, "--write-decisions=review.json").status, 0);
    const review = JSON.parse(f.read(".", "review.json"));
    review.decisions[0].resolution = { action: "migrate" };
    writeFileSync(f.path("review.json"), JSON.stringify(review));
    const drafted = f.run(...generate, "--draft", "--decisions", "review.json");
    assert.equal(drafted.status, 0, drafted.stderr);
  };

  /** The branch converts x with its own MODIFY, finalized, and is rebased onto the target. */
  const converted = (t: TestContext) => {
    const f = project(t, "mysql");
    const before = table("id integer, x double");
    f.generate("migrations", [before]);
    f.fork();
    f.generate("target", [before, b]);
    migrateDraft(f);
    convertDraft(f, "draft.up.sql", conversion);
    convertDraft(f, "draft.down.sql", "ALTER TABLE `t` MODIFY COLUMN `x` double;");
    const finalized = f.run("finalize", "migrations");
    assert.equal(finalized.status, 0, finalized.stderr);
    f.writeSchema(table("id integer, x bigint"), b, e);
    const apply = regenerate(f, "000002.up.sql");
    answerRegenerated(f, { action: "migrate" });
    return { apply, f };
  };

  const answerOverlap = (f: ReturnType<typeof project>, action: string) => {
    const [decision, ...others] = overlaps(f);
    assert.deepEqual(others, []);
    assert.match(decision.message, /edits the conversion of t\.x, which the regenerated/);
    const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    document.decisions.find((item: { id: string }) => item.id === decision.id).resolution = {
      action,
    };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  };

  test("keep_carried replaces the group and down converts back with a guarded MODIFY", (t) => {
    const { apply, f } = converted(t);
    answerOverlap(f, "keep_carried");
    const result = apply();
    assert.equal(result.status, 0, result.stderr);
    const statements = (name: string) => f.read("migrations", name).replaceAll(/^--.*$/gm, "");
    const up = statements("000003.up.sql");
    assert.equal(occurrences(up, conversion), 1, up);
    assert.doesNotMatch(up, /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
    const down = statements("000003.down.sql");
    assert.match(down, /CHECK \(.*MODIFY COLUMN x DOUBLE;/s);
    assert.doesNotMatch(down, /__uncutsql_old|(RENAME|ADD|DROP) COLUMN/);
    assert.doesNotMatch(f.read("migrations", "000003.down.sql"), /"migrate"/);
    verified(f);
  });

  test("keep_regenerated drops the carried MODIFY, which leaves the fill to write", (t) => {
    const { apply, f } = converted(t);
    answerOverlap(f, "keep_regenerated");
    f.refusesWith(
      apply,
      /drops t\.x \(answered migrate\), but no surviving column's content reads it/,
      /Nothing was written/,
    );
  });
});

// ADR 0050 encoding h: a stale draft asks nothing, so the retype refuses finalize.
test("sqlite: finalize refuses a stale draft that reads a column retyped on the tip", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", ["CREATE TABLE t (id integer, x integer);"]);
  f.fork();
  guarded(f, "target", ["CREATE TABLE t (id integer, x real);"]);
  f.writeSchema("CREATE TABLE t (id integer, x integer, n integer);");
  assert.equal(f.run("generate", "schema.sql", "migrations", "--draft").status, 0);
  const draft = f.read("migrations", "draft.up.sql");
  const edited = draft.replace(/COMMIT;|$/, (end) => `UPDATE t SET n = x;\n${end}`);
  writeFileSync(f.path("migrations", "draft.up.sql"), edited);
  for (const name of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
    cpSync(f.path("target", name), f.path("migrations", name));
  }
  f.writeSchema("CREATE TABLE t (id integer, x real, n integer);");
  f.refusesWith(
    () => f.run("finalize", "migrations"),
    /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql .*retyped main\.t\.x from integer to real/i,
  );
});
