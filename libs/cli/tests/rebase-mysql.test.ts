import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import type { MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";
import {
  cli,
  modelOf,
  mysqlDialect,
  project as mysqlProject,
  parse,
  preamble,
} from "./mysql-externals-helpers.ts";
import { a, b, body, dataMigration, project, renamedColumn, verified } from "./rebase-fixtures.ts";

// MYF-04: the MySQL editStatements/carryStatements hooks end to end: skip and retarget of DDL and
// data statements. `rebase.test.ts` runs the scenarios shared with PostgreSQL and SQLite.

/** The fixed first comment line of a MySQL migration script. */
const H =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

const baseSchema = "CREATE TABLE a (id INT);";

const targetSchema = "CREATE TABLE z (id INT);";

const branchSchema = ["CREATE TABLE a (id INT, x INT);", "CREATE TABLE b (id INT);"];

/**
 * The fixture graph: the base creates a, the target renames a to z, and the branch adds column x
 * of a and creates b. Rebasing the branch onto the target leaves its `ALTER TABLE a` undeclared.
 */
const graph = (t: TestContext, after: string[]) => {
  const f = project(t, "mysql");
  f.generate("migrations", [baseSchema]);
  f.fork();
  // The target renames a to z; the review file holds exactly that one decision.
  f.writeSchema(targetSchema);
  const generate = ["generate", "schema.sql", "target", "--confirm-externals"];
  const review = f.run(...generate, "--write-decisions=review.json");
  assert.equal(review.status, 0, review.stderr);
  const asked = JSON.parse(f.read(".", "review.json"));
  assert.equal(asked.decisions.length, 1);
  asked.decisions[0].resolution = { action: "rename", target: "z" };
  writeFileSync(f.path("review.json"), JSON.stringify(asked));
  // The unchanged id column raises no nested column decision.
  const merged = f.run(...generate, "--merge-decisions=review.json");
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(JSON.parse(f.read(".", "review.json")).decisions.length, 1);
  const generated = f.run(...generate, "--decisions", "review.json");
  assert.equal(generated.status, 0, generated.stderr);
  // The branch is additive DDL: it needs no decision and records none.
  f.generate("migrations", branchSchema);
  const branchUp = f.read("migrations", "000002.up.sql");
  assert.ok(!branchUp.includes("-- uncutsql-decisions:"), branchUp);
  assert.equal(
    body(branchUp),
    `${H}\nALTER TABLE a ADD COLUMN x INT AFTER id;\nCREATE TABLE b (id INT);\n`,
  );
  // The decisions are written without touching either migration directory.
  f.writeSchema(...after);
  const migrations = f.snapshot("migrations");
  const targetBefore = f.snapshot("target");
  const written = f.rebase("--write-decisions");
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(f.snapshot("migrations"), migrations);
  assert.deepEqual(f.snapshot("target"), targetBefore);
  // One statement decision, and no top-level migration member: nothing is regenerated.
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const { $schema, ...rest } = document;
  assert.ok($schema.endsWith("node_modules/@uncutsql/cli/schemas/rebase.schema.json"), $schema);
  assert.deepEqual(rest, {
    decisions: [
      {
        code: "UndeclaredTable",
        id: `${hashMigrationPair(branchUp, f.read("migrations", "000002.down.sql"))}/1`,
        message: "ALTER TABLE a ADD COLUMN x: table a is not declared by an earlier statement",
        migration: "000002.up.sql",
        resolution: { action: "pending" },
        statement: 1,
      },
    ],
    onto: f.lock("target").lastMigrationSha256,
    version: 1,
  });
  const answer = (resolution: object) => {
    const value = JSON.parse(f.read(".", "uncutsql.rebase.json"));
    value.decisions[0].resolution = resolution;
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  const apply = () => f.rebase("--decisions", "uncutsql.rebase.json");
  return { ...f, answer, apply, targetBefore };
};

/** The rebased branch migration, checked against the target, the lock and the schema sources. */
const rebased = (f: ReturnType<typeof graph>, expectedBody: string) => {
  const targetUp = f.read("target", "000002.up.sql");
  const targetDown = f.read("target", "000002.down.sql");
  // The target's migration is copied byte-for-byte and its directory is unchanged.
  assert.equal(f.read("migrations", "000002.up.sql"), targetUp);
  assert.equal(f.read("migrations", "000002.down.sql"), targetDown);
  assert.deepEqual(f.snapshot("target"), f.targetBefore);
  const up = f.read("migrations", "000003.up.sql");
  const down = f.read("migrations", "000003.down.sql");
  const lock = f.lock("migrations");
  const chainHeader = `-- uncutsql-chain v1 ${hashMigrationPair(targetUp, targetDown)} ${schemaDigest(lock.database)}\n`;
  assert.equal(up, chainHeader + expectedBody);
  assert.equal(down, "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n");
  assert.equal(lock.lastMigrationId, 3);
  assert.equal(lock.lastMigrationSha256, hashMigrationPair(up, down));
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
  const generate = f.run("generate");
  assert.equal(generate.stdout, "No schema changes.\n", generate.stderr);
};

test("mysql: rebase skips a statement on a renamed table", (t) => {
  const f = graph(t, ["CREATE TABLE z (id INT);", "CREATE TABLE b (id INT);"]);
  f.answer({ action: "skip" });
  const result = f.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: skipped statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  // The skipped statement leaves its line blank: the trivia around it is preserved.
  rebased(f, `${H}\n\nCREATE TABLE b (id INT);\n`);
});

test("mysql: rebase retargets a statement on a renamed table", (t) => {
  const f = graph(t, ["CREATE TABLE z (id INT, x INT);", "CREATE TABLE b (id INT);"]);
  // A retarget to a missing table still fails and writes nothing in either directory.
  f.answer({ action: "retarget", target: "missing" });
  f.refusesWith(
    f.apply,
    /000002\.up\.sql statement 1: .*missing/,
    /A retargeted statement still fails\. Nothing was written\./,
  );
  f.answer({ action: "retarget", target: "z" });
  const result = f.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: retargeted statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  rebased(f, `${H}\nALTER TABLE z ADD COLUMN x INT AFTER id;\nCREATE TABLE b (id INT);\n`);
});

/** A retargeted write has other findings than the authored one (ADR 0050): keeps it. */
const keepRetargeted = (f: ReturnType<typeof project>) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  assert.equal(document.decisions.at(-1).code, "Analysis");
  document.decisions.at(-1).resolution = { action: "keep" };
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
};

test("mysql: rebase retargets an UPDATE with WHERE on a renamed column", (t) => {
  const f = renamedColumn(t, "mysql");
  dataMigration(f, [f.before, b], { up: "UPDATE a SET x = 2 WHERE x = 1;" });
  f.writeSchema(f.renamed, b);
  f.write("--write-decisions");
  f.answer({ action: "retarget", target: "y" });
  keepRetargeted(f);
  const result = f.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Edited 000002\.up\.sql as 000003\.up\.sql: retargeted statement/);
  assert.match(f.read("migrations", "000003.up.sql"), /^UPDATE a SET y = 2 WHERE y = 1;$/m);
  verified(f);
  assert.equal(f.run("generate").stdout, "No schema changes.\n");
});

test("mysql: rebase retargets a DELETE on a renamed table", (t) => {
  const f = project(t, "mysql");
  f.generate("migrations", [a]);
  f.fork();
  f.writeSchema("CREATE TABLE z (id integer);");
  const generate = ["generate", "schema.sql", "target"];
  const review = f.run(...generate, "--write-decisions=review.json");
  assert.equal(review.status, 0, review.stderr);
  const asked = JSON.parse(f.read(".", "review.json"));
  asked.decisions[0].resolution = { action: "rename", target: "z" };
  writeFileSync(f.path("review.json"), JSON.stringify(asked));
  const generated = f.run(...generate, "--decisions", "review.json");
  assert.equal(generated.status, 0, generated.stderr);
  dataMigration(f, [a, b], { up: "DELETE FROM a WHERE a.id = 1;" });
  f.writeSchema("CREATE TABLE z (id integer);", b);
  const written = f.rebase("--write-decisions");
  assert.equal(written.status, 0, written.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.decisions[0].resolution = { action: "retarget", target: "z" };
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  keepRetargeted(f);
  const result = f.rebase("--decisions", "uncutsql.rebase.json");
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.read("migrations", "000003.up.sql"), /^DELETE FROM z WHERE z\.id = 1;$/m);
  verified(f);
  assert.equal(f.run("generate").stdout, "No schema changes.\n");
});

// MYF-03: external-aware rebase coverage. Every graph below manages two databases (app, audit)
// and declares auth.users external, referenced by the managed foreign keys of app.child and
// app.message. Initial files and locks come from real CLI generate runs through the shared
// helper; the rebase commands run on the production dialect, which reports supportsExternals and
// replays the external references seeded from the schema declarations. DDL only: no data statement
// is carried or regenerated here.

const declarations =
  "DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));\n";

const eventTable = "CREATE TABLE audit.event (id INT PRIMARY KEY);\n";

const logTable = "CREATE TABLE audit.log (id INT PRIMARY KEY);\n";

const messageTable =
  "CREATE TABLE app.message (id INT PRIMARY KEY, user_email VARCHAR(10) NOT NULL, CONSTRAINT message_email_fk FOREIGN KEY (user_email) REFERENCES auth.users (email));\n";

/** The generated form of `messageTable`, as the real lowering writes it. */
const messageSql =
  "CREATE TABLE app.message (id INT NOT NULL, user_email VARCHAR(10) NOT NULL, PRIMARY KEY (id), INDEX message_email_fk (user_email), CONSTRAINT message_email_fk FOREIGN KEY (user_email) REFERENCES auth.users (email));\n";

/** app.child or its rename, with an optional added column and an optional foreign key. */
const childTable = (
  name: string,
  options: { readonly extra?: string; readonly fk?: boolean } = {},
) =>
  `CREATE TABLE app.${name} (id INT PRIMARY KEY, user_id INT NOT NULL${options.extra ?? ""}${options.fk === false ? "" : ", CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id)"});\n`;

/** The table-rename graph: the target renames app.child to app.kid, the branch adds note and message. */
const tableGraph = {
  base: `${preamble}${declarations}${childTable("child")}${eventTable}`,
  branch: [
    `${preamble}${declarations}${childTable("child", { extra: ", note VARCHAR(10)" })}${messageTable}${eventTable}`,
  ],
  rename: "kid",
  target: `${preamble}${declarations}${childTable("kid")}${eventTable}`,
};

const afterSkip = `${preamble}${declarations}${childTable("kid")}${messageTable}${eventTable}`;

const afterRetarget = `${preamble}${declarations}${childTable("kid", { extra: ", note VARCHAR(10)" })}${messageTable}${eventTable}`;

/** The column-rename graph: the target renames the plain column nick to nickname. */
const columnBase = `${preamble}${declarations}${childTable("child", { extra: ", nick VARCHAR(10)" })}${eventTable}`;

const columnTarget = `${preamble}${declarations}${childTable("child", { extra: ", nickname VARCHAR(10)" })}${eventTable}`;

const columnModified = `${preamble}${declarations}${childTable("child", { extra: ", nick VARCHAR(10) NOT NULL" })}${messageTable}${eventTable}`;

const columnModifiedAfter = `${preamble}${declarations}${childTable("child", { extra: ", nickname VARCHAR(10) NOT NULL" })}${messageTable}${eventTable}`;

const columnPositioned = `${preamble}${declarations}${childTable("child", { extra: ", nick VARCHAR(10), note VARCHAR(10)" })}${messageTable}${eventTable}`;

const columnPositionedAfter = `${preamble}${declarations}${childTable("child", { extra: ", nickname VARCHAR(10), note VARCHAR(10)" })}${messageTable}${eventTable}`;

/** The multi-action graph: the branch adds two columns in one ALTER TABLE statement. */
const multiGraph = {
  base: tableGraph.base,
  branch: [
    `${preamble}${declarations}${childTable("child", { extra: ", note VARCHAR(10), tag VARCHAR(10)" })}${messageTable}${eventTable}`,
  ],
  rename: "kid",
  target: tableGraph.target,
};

const afterMulti = `${preamble}${declarations}${childTable("kid", { extra: ", note VARCHAR(10), tag VARCHAR(10)" })}${messageTable}${eventTable}`;

/**
 * The reliance graph: a common migration drops the foreign key, so its generated down re-adds it.
 * The branch owns two migrations, the first edited by the rebase and the second kept.
 */
const reliedGraph = {
  base: tableGraph.base,
  branch: [
    `${preamble}${declarations}${childTable("child", { extra: ", note VARCHAR(10)", fk: false })}${messageTable}${eventTable}`,
    `${preamble}${declarations}${childTable("child", { extra: ", note VARCHAR(10)", fk: false })}${messageTable}${eventTable}${logTable}`,
  ],
  common: `${preamble}${declarations}${childTable("child", { fk: false })}${eventTable}`,
  rename: "kid",
  target: `${preamble}${declarations}${childTable("kid", { fk: false })}${eventTable}`,
};

const reliedAfter = `${preamble}${declarations}${childTable("kid", { extra: ", note VARCHAR(10)", fk: false })}${messageTable}${eventTable}${logTable}`;

/**
 * The branch-only graph: the base declares no external, the target never sees one, and the
 * branch's own migration adds the declaration and the child foreign key. Parallels the
 * branch-only-known external control of rebase.test.ts.
 */
const branchOnlyGraph = {
  base: `${preamble}${eventTable}`,
  branch: [`${preamble}${declarations}${childTable("child")}${eventTable}`],
  target: `${preamble}${eventTable}${logTable}`,
};

const branchOnlyAfter = `${preamble}${declarations}${childTable("child")}${eventTable}${logTable}`;

const branchOnlyChanged = branchOnlyAfter.replace("email VARCHAR(10)", "email VARCHAR(20)");

const auditLogDeclaration =
  "DECLARE EXTERNAL TABLE auth.AuditLog (id INT NOT NULL, PRIMARY KEY (id));\n";

const branchOnlyCaseVariant = `${preamble}${declarations}${auditLogDeclaration}${childTable("child")}${eventTable}${logTable}`;

const branchOnlyCaseMismatch = branchOnlyAfter.replace(
  "DECLARE EXTERNAL TABLE auth.users",
  "DECLARE EXTERNAL TABLE auth.Users",
);

const primaryKey = { columns: ["id"], kind: "PrimaryKey" } as const;

const uniqueKey = { columns: ["email"], kind: "Unique" } as const;

interface ExternalSchemas {
  readonly base: string;
  readonly branch: readonly string[];
  readonly common?: string;
  readonly rename?: string;
  readonly target: string;
}

/**
 * Builds a rebase graph in the shared helper's project: real generated base, an optional common
 * migration on both sides, the target's rename answered in its review file, and the branch's own
 * migrations. The config selects the production dialect, which reports supportsExternals.
 */
const externalGraph = (t: TestContext, schemas: ExternalSchemas) => {
  const f = mysqlProject(t);
  const root = join(f.directory, "..");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
  const put = (name: string, content: string) => writeFileSync(join(root, name), content);
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const snapshot = (directory: string) =>
    Object.fromEntries(
      readdirSync(join(root, directory))
        .sort()
        .map((name) => [name, read(`${directory}/${name}`)]),
    );
  const generated = (
    result: { readonly status: number | null; readonly stderr: string },
    label: string,
  ) => assert.equal(result.status, 0, `${label}: ${result.stderr}`);

  generated(f.generate(schemas.base, { confirm: true }), "base");
  cpSync(f.directory, join(root, "target"), { recursive: true });
  if (schemas.common !== undefined) {
    generated(f.generate(schemas.common, { confirm: true }), "branch common");
    generated(run("generate", "schema.sql", "target", "--confirm-externals"), "target common");
  }
  put("schema.sql", schemas.target);
  if (schemas.rename === undefined) {
    // No rename: the target's own migration is a plain generate.
    generated(run("generate", "schema.sql", "target", "--confirm-externals"), "target");
  } else {
    // The target's own migration: a rename answered in its review file, exactly one decision.
    const target = ["generate", "schema.sql", "target", "--confirm-externals"];
    generated(run(...target, "--write-decisions=review.json"), "target review");
    const review = JSON.parse(read("review.json"));
    assert.equal(review.decisions.length, 1);
    review.decisions[0].resolution = { action: "rename", target: schemas.rename };
    put("review.json", JSON.stringify(review));
    generated(run(...target, "--merge-decisions=review.json"), "target merge");
    assert.equal(JSON.parse(read("review.json")).decisions.length, 1);
    generated(run(...target, "--decisions", "review.json"), "target generate");
  }
  for (const schema of schemas.branch) {
    generated(f.generate(schema, { confirm: true }), "branch");
  }
  const own = schemas.common === undefined ? 2 : 3;
  const lockOf = (directory: string) => JSON.parse(read(`${directory}/uncutsql.lock.json`));
  return {
    answer: (resolution: object) => {
      const document = JSON.parse(read("uncutsql.rebase.json"));
      document.decisions[0].resolution = resolution;
      put("uncutsql.rebase.json", JSON.stringify(document));
    },
    apply: () => run("rebase", "--onto", "target", "--decisions", "uncutsql.rebase.json"),
    branchDown: read(`migrations/00000${own}.down.sql`),
    branchUp: read(`migrations/00000${own}.up.sql`),
    f,
    onto: lockOf("target").lastMigrationSha256 as string,
    own,
    put,
    read,
    rebase: (...args: string[]) => run("rebase", "--onto", "target", ...args),
    root,
    run,
    snapshot,
    targetDown: read(`target/00000${own}.down.sql`),
    targetUp: read(`target/00000${own}.up.sql`),
    writeDecisions: () => run("rebase", "--onto", "target", "--write-decisions"),
  };
};

/** The written rebase decision document: exactly one pending decision on the first own statement. */
const expectDecision = (g: ReturnType<typeof externalGraph>, code: string, message: string) => {
  const document = JSON.parse(g.read("uncutsql.rebase.json"));
  const { $schema, ...rest } = document;
  assert.ok($schema.endsWith("node_modules/@uncutsql/cli/schemas/rebase.schema.json"), $schema);
  assert.deepEqual(rest, {
    decisions: [
      {
        code,
        id: `${hashMigrationPair(g.branchUp, g.branchDown)}/1`,
        message,
        migration: `00000${g.own}.up.sql`,
        resolution: { action: "pending" },
        statement: 1,
      },
    ],
    onto: g.onto,
    version: 1,
  });
};

/** The rebased tip migration, checked against the target tip, the lock and the schema sources. */
const expectTip = (
  g: ReturnType<typeof externalGraph>,
  options: {
    readonly after: string;
    readonly body: string;
    readonly down: string;
    readonly id: number;
    readonly verified: string;
  },
) => {
  const up = g.read(`migrations/00000${options.id}.up.sql`);
  const down = g.read(`migrations/00000${options.id}.down.sql`);
  const lock = g.f.lock();
  assert.equal(
    up,
    `-- uncutsql-chain v1 ${g.onto} ${schemaDigest(lock.database)}\n${options.body}`,
  );
  assert.equal(down, options.down);
  assert.equal(lock.lastMigrationId, options.id);
  assert.equal(lock.lastMigrationSha256, hashMigrationPair(up, down));
  assert.deepEqual(lock.database, modelOf(options.after));
  const verify = g.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.stdout, options.verified);
  const generate = g.run("generate");
  assert.equal(generate.status, 0, generate.stderr);
  assert.equal(generate.stdout, "No schema changes.\n");
  return up;
};

/** A relation name as the MySQL AST writes it, quotes already removed by the parser. */
interface RelationName {
  readonly database?: string;
  readonly name: string;
}

/** The statement shapes whose targets the managed-only guard reads (a pick of the MySQL AST). */
type GuardedStatement =
  | { readonly _tag: "AlterDatabase" | "CreateDatabase" | "DropDatabase"; readonly name: string }
  | { readonly _tag: "AlterTable"; readonly table: RelationName }
  | { readonly _tag: "CreateIndex"; readonly database?: string; readonly table: string }
  | {
      readonly _tag: "CreateTable" | "CreateView" | "DeclareExternalTable";
      readonly database?: string;
      readonly name: string;
    }
  | { readonly _tag: "DropTable"; readonly tables: readonly RelationName[] }
  | { readonly _tag: "DropView"; readonly views: readonly RelationName[] }
  | {
      readonly _tag: "RenameTable";
      readonly renames: readonly { readonly from: RelationName; readonly to: RelationName }[];
    };

/**
 * The database each statement targets. A database statement's own name is the database; a
 * relation statement's qualifier is, and an unqualified relation targets the connection database.
 */
const targetedDatabases = (statement: GuardedStatement): readonly (string | undefined)[] => {
  switch (statement._tag) {
    case "AlterDatabase":
    case "CreateDatabase":
    case "DropDatabase":
      return [statement.name];
    case "AlterTable":
      return [statement.table.database];
    case "CreateIndex":
      return [statement.database];
    case "CreateTable":
    case "CreateView":
    case "DeclareExternalTable":
      return [statement.database];
    case "DropTable":
      return statement.tables.map((table) => table.database);
    case "DropView":
      return statement.views.map((view) => view.database);
    case "RenameTable":
      return statement.renames.flatMap(({ from, to }) => [from.database, to.database]);
  }
};

/**
 * No emitted migration file may declare an external table or target the external database with
 * DDL. Identities are read from the parsed statements, so quoted identifiers and the SCHEMA
 * synonym cannot bypass the check; managed foreign keys referencing the external table are not
 * targets and stay allowed.
 */
const assertManagedOnlySql = (sql: string, label: string, external = "auth") => {
  const statements = parse(sql) as readonly GuardedStatement[];
  for (const statement of statements) {
    assert.notEqual(statement._tag, "DeclareExternalTable", `${label}: declares an external table`);
    for (const database of targetedDatabases(statement)) {
      assert.ok(
        database === undefined || database.toLowerCase() !== external.toLowerCase(),
        `${label}: ${statement._tag} targets the external database ${database}`,
      );
    }
  }
};

/** Every emitted migration file stays managed-only, read as parsed statement identities. */
const assertManagedOnly = (g: ReturnType<typeof externalGraph>, external = "auth") => {
  for (const name of readdirSync(g.f.directory).filter((name) => name.endsWith(".sql"))) {
    assertManagedOnlySql(g.read(`migrations/${name}`), name, external);
  }
};

test("mysql: rebase replays external references on the production dialect", (t) => {
  // Activation proof: the production dialect reports supportsExternals, so the rebase replay is
  // seeded with the schema's declarations and reaches the statement decision directly.
  assert.equal(mysqlDialect.supportsExternals, true);
  const g = externalGraph(t, tableGraph);
  g.put("schema.sql", afterRetarget);
  const before = [g.snapshot("migrations"), g.snapshot("target")];
  const written = g.writeDecisions();
  assert.equal(written.status, 0, written.stderr);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], before);
});

test("mysql: rebase skips a statement on a renamed table with external references", async (t) => {
  const g = externalGraph(t, tableGraph);
  // The branch's own migration is real generated SQL and records no decision.
  assert.equal(
    body(g.branchUp),
    `${H}\nALTER TABLE app.child ADD COLUMN note VARCHAR(10) AFTER user_id;\n${messageSql}`,
  );
  assert.ok(!g.branchUp.includes("-- uncutsql-decisions:"));
  g.put("schema.sql", afterSkip);
  const migrations = g.snapshot("migrations");
  const target = g.snapshot("target");
  const written = g.writeDecisions();
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(g.snapshot("migrations"), migrations);
  assert.deepEqual(g.snapshot("target"), target);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  g.answer({ action: "skip" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: skipped statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  // The target's migration is copied byte-for-byte and its directory is unchanged.
  assert.equal(g.read("migrations/000002.up.sql"), g.targetUp);
  assert.equal(g.read("migrations/000002.down.sql"), g.targetDown);
  assert.deepEqual(g.snapshot("target"), target);
  // The skipped statement leaves its line blank: the trivia around it is preserved.
  const up = expectTip(g, {
    after: afterSkip,
    body: `${H}\n\n${messageSql}`,
    down: "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
    id: 3,
    verified: "Verified 3 migration(s).\n",
  });
  assert.ok(!up.includes("-- uncutsql-decisions:"));
  assertManagedOnly(g);
  // The rebased chain derives each document's external reliance from the lock.
  const relied = await g.f.record("up", g.f.at(0));
  assert.deepEqual(relied.warnings, []);
  assert.deepEqual(
    relied.sources.map((source) => source.id),
    [1, 2, 3],
  );
  assert.deepEqual(relied.sources[0]!.externals, {
    tables: [g.f.expectTable("users", ["id"], primaryKey)],
  });
  assert.deepEqual(relied.sources[1]!.externals, {});
  assert.deepEqual(relied.sources[2]!.externals, {
    tables: [g.f.expectTable("users", ["email"], uniqueKey)],
  });
});

test("mysql: rebase retargets a statement on a renamed table with external references", async (t) => {
  const g = externalGraph(t, tableGraph);
  g.put("schema.sql", afterRetarget);
  const migrations = g.snapshot("migrations");
  const target = g.snapshot("target");
  assert.equal(g.writeDecisions().status, 0);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  // A retarget to a missing table still fails and writes nothing in either directory.
  g.answer({ action: "retarget", target: "missing" });
  const missing = g.apply();
  assert.equal(missing.status, 1);
  assert.match(
    missing.stderr,
    /000002\.up\.sql statement 1: ALTER TABLE app\.missing ADD COLUMN note: table app\.missing is not declared by an earlier statement/,
  );
  assert.match(missing.stderr, /A retargeted statement still fails\. Nothing was written\./);
  assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], [migrations, target]);
  // A qualified name is not one unqualified MySQL name, and also writes nothing.
  g.answer({ action: "retarget", target: "app.kid" });
  const qualified = g.apply();
  assert.equal(qualified.status, 1);
  assert.match(qualified.stderr, /"app\.kid" is not one unqualified MySQL name/);
  assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], [migrations, target]);
  // The supported retarget rewrites the table name and keeps the external reference.
  g.answer({ action: "retarget", target: "kid" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: retargeted statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.doesNotMatch(result.stdout, /Regenerated|Carried statement|-- Fill/);
  assert.equal(g.read("migrations/000002.up.sql"), g.targetUp);
  assert.equal(g.read("migrations/000002.down.sql"), g.targetDown);
  assert.deepEqual(g.snapshot("target"), target);
  const up = expectTip(g, {
    after: afterRetarget,
    body: `${H}\nALTER TABLE app.kid ADD COLUMN note VARCHAR(10) AFTER user_id;\n${messageSql}`,
    down: "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
    id: 3,
    verified: "Verified 3 migration(s).\n",
  });
  assert.ok(!up.includes("-- uncutsql-decisions:"));
  assertManagedOnly(g);
  // The edited migration's down is unavailable and derives no reliance.
  const rolled = await g.f.record("down", g.f.at(3));
  assert.deepEqual(rolled.warnings, []);
  assert.deepEqual(
    rolled.sources.map((source) => source.id),
    [3],
  );
  assert.deepEqual(rolled.sources[0]!.down, {
    reason: "rebase edited statements 1 of the up SQL.",
    text: "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
  });
  // Up reliance over the rebased chain, per document.
  const relied = await g.f.record("up", g.f.at(0));
  assert.deepEqual(relied.warnings, []);
  assert.deepEqual(
    relied.sources.map((source) => source.id),
    [1, 2, 3],
  );
  assert.deepEqual(relied.sources[0]!.externals, {
    tables: [g.f.expectTable("users", ["id"], primaryKey)],
  });
  assert.deepEqual(relied.sources[1]!.externals, {});
  assert.deepEqual(relied.sources[2]!.externals, {
    tables: [g.f.expectTable("users", ["email"], uniqueKey)],
  });
});

test("mysql: rebase retargets a statement on a renamed column with external references", (t) => {
  const g = externalGraph(t, {
    base: columnBase,
    branch: [columnModified],
    rename: "nickname",
    target: columnTarget,
  });
  // The nullability change is real generated SQL, with its warning line.
  assert.equal(
    body(g.branchUp),
    `${H}\n-- WARNING: Column nick of app.child becomes NOT NULL; the statement fails if a row holds NULL.\nALTER TABLE app.child MODIFY COLUMN nick VARCHAR(10) NOT NULL;\n${messageSql}`,
  );
  g.put("schema.sql", columnModifiedAfter);
  const target = g.snapshot("target");
  assert.equal(g.writeDecisions().status, 0);
  expectDecision(
    g,
    "UndeclaredColumn",
    "ALTER TABLE app.child MODIFY COLUMN nick: column nick is not a column of app.child",
  );
  g.answer({ action: "retarget", target: "nickname" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nEdited 000002.up.sql as 000003.up.sql: retargeted statement 1\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.equal(g.read("migrations/000002.up.sql"), g.targetUp);
  assert.equal(g.read("migrations/000002.down.sql"), g.targetDown);
  assert.deepEqual(g.snapshot("target"), target);
  // The retarget rewrites the column name; the warning line keeps the original spelling (trivia).
  const up = expectTip(g, {
    after: columnModifiedAfter,
    body: `${H}\n-- WARNING: Column nick of app.child becomes NOT NULL; the statement fails if a row holds NULL.\nALTER TABLE app.child MODIFY COLUMN nickname VARCHAR(10) NOT NULL;\n${messageSql}`,
    down: "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
    id: 3,
    verified: "Verified 3 migration(s).\n",
  });
  assert.ok(!up.includes("-- uncutsql-decisions:"));
  assertManagedOnly(g);
});

test("mysql: rebase refuses ambiguous retargets and writes nothing", (t) => {
  // A position reference (AFTER nick) is a reference the retarget walk deliberately does not reach.
  const position = externalGraph(t, {
    base: columnBase,
    branch: [columnPositioned],
    rename: "nickname",
    target: columnTarget,
  });
  assert.equal(
    body(position.branchUp),
    `${H}\nALTER TABLE app.child ADD COLUMN note VARCHAR(10) AFTER nick;\n${messageSql}`,
  );
  position.put("schema.sql", columnPositionedAfter);
  const beforePosition = [position.snapshot("migrations"), position.snapshot("target")];
  assert.equal(position.writeDecisions().status, 0);
  expectDecision(
    position,
    "UndeclaredColumn",
    "ALTER TABLE app.child ADD COLUMN note: AFTER names nick, which is not a column of app.child at this point of the statement",
  );
  position.answer({ action: "retarget", target: "nickname" });
  const refused = position.apply();
  assert.equal(refused.status, 1);
  assert.equal(
    refused.stderr,
    "migrations/000002.up.sql statement 1: Retargeting statement 1 for UndeclaredColumn is not supported yet\n",
  );
  assert.deepEqual([position.snapshot("migrations"), position.snapshot("target")], beforePosition);
  // A multi-action ALTER TABLE is likewise refused, here on the renamed table.
  const multi = externalGraph(t, multiGraph);
  assert.equal(
    body(multi.branchUp),
    `${H}\nALTER TABLE app.child ADD COLUMN note VARCHAR(10) AFTER user_id, ADD COLUMN tag VARCHAR(10) AFTER note;\n${messageSql}`,
  );
  multi.put("schema.sql", afterMulti);
  const beforeMulti = [multi.snapshot("migrations"), multi.snapshot("target")];
  assert.equal(multi.writeDecisions().status, 0);
  expectDecision(
    multi,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  multi.answer({ action: "retarget", target: "kid" });
  const refusedMulti = multi.apply();
  assert.equal(refusedMulti.status, 1);
  assert.equal(
    refusedMulti.stderr,
    "migrations/000002.up.sql statement 1: Retargeting statement 1 for UndeclaredTable is not supported yet\n",
  );
  assert.deepEqual([multi.snapshot("migrations"), multi.snapshot("target")], beforeMulti);
});

test("mysql: rebase regenerates the pair with external references", async (t) => {
  const g = externalGraph(t, tableGraph);
  g.put("schema.sql", afterRetarget);
  const target = g.snapshot("target");
  assert.equal(g.writeDecisions().status, 0);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  g.answer({ action: "regenerate" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nRegenerated 000002.up.sql as 000003.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.equal(g.read("migrations/000002.up.sql"), g.targetUp);
  assert.equal(g.read("migrations/000002.down.sql"), g.targetDown);
  assert.deepEqual(g.snapshot("target"), target);
  // The regenerated pair is fresh generated SQL: no decisions line, a real reversible down.
  const up = expectTip(g, {
    after: afterRetarget,
    body: `${H}\nALTER TABLE app.kid ADD COLUMN note VARCHAR(10) AFTER user_id;\n${messageSql}`,
    down: `${H}\n-- WARNING: Dropping table app.message removes all its data.\n-- WARNING: Dropping column note of app.kid removes its data.\nALTER TABLE app.kid ADD CONSTRAINT __uncutsql_guard_1 CHECK (note IS NULL);\nALTER TABLE app.message ADD CONSTRAINT __uncutsql_guard_2 CHECK (FALSE);\nDROP TABLE app.message;\nALTER TABLE app.kid DROP COLUMN note;`,
    id: 3,
    verified: "Verified 3 migration(s).\n",
  });
  assert.ok(!up.includes("-- uncutsql-decisions:"));
  assertManagedOnly(g);
  // The regenerated down is real SQL and references no external.
  const rolled = await g.f.record("down", g.f.at(3));
  assert.deepEqual(rolled.warnings, []);
  const script = rolled.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, {});
});

test("mysql: rebase onto a compacted target replays the baseline document with external references", async (t) => {
  const g = externalGraph(t, reliedGraph);
  // Compact the target's common prefix: the baseline document holds the external reference.
  const pair2 = hashMigrationPair(g.read("target/000002.up.sql"), g.read("target/000002.down.sql"));
  await Effect.runPromise(
    compactGenerated(
      {
        compact: (prefix: readonly { readonly sql: string }[]) =>
          Effect.succeed(prefix.map((file) => file.sql.split("\n").slice(1).join("\n")).join("")),
        dialect: "mysql",
      } as unknown as MigrationExecutor,
      join(g.root, "target"),
      2,
      () => Effect.succeed(true),
    ),
  );
  const baselineUp = g.read("target/baseline-000002.up.sql");
  const baselineDown = g.read("target/baseline-000002.down.sql");
  g.put("schema.sql", reliedAfter);
  const before = [g.snapshot("migrations"), g.snapshot("target")];
  // The production dialect replays the compacted baseline document with the declarations seeded
  // from the schema, reaching the statement decision directly.
  const target = g.snapshot("target");
  const written = g.writeDecisions();
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(g.snapshot("migrations"), before[0]);
  assert.deepEqual(g.snapshot("target"), target);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  g.answer({ action: "retarget", target: "kid" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied baseline-000002.up.sql–000003.up.sql from target\nEdited 000003.up.sql as 000004.up.sql: retargeted statement 1\nKept 000004.up.sql as 000005.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.deepEqual(readdirSync(g.f.directory).sort(), [
    "000003.down.sql",
    "000003.up.sql",
    "000004.down.sql",
    "000004.up.sql",
    "000005.down.sql",
    "000005.up.sql",
    "baseline-000002.down.sql",
    "baseline-000002.up.sql",
    "uncutsql.lock.json",
  ]);
  // The baseline and the target's own migration are copied byte-for-byte; the target is unchanged.
  assert.equal(g.read("migrations/baseline-000002.up.sql"), baselineUp);
  assert.equal(g.read("migrations/baseline-000002.down.sql"), baselineDown);
  assert.equal(g.read("migrations/000003.up.sql"), g.targetUp);
  assert.equal(g.read("migrations/000003.down.sql"), g.targetDown);
  assert.deepEqual(g.snapshot("target"), target);
  // The edited migration is chained onto the target tip; the lock keeps the baseline.
  const up = g.read("migrations/000004.up.sql");
  assert.ok(up.startsWith(`-- uncutsql-chain v1 ${g.onto} `), up);
  assert.equal(
    body(up),
    `${H}\nALTER TABLE app.kid ADD COLUMN note VARCHAR(10) AFTER user_id;\n${messageSql}`,
  );
  assert.equal(
    g.read("migrations/000004.down.sql"),
    "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
  );
  const lock = g.f.lock();
  assert.deepEqual(lock.baseline, {
    checkpoint: pair2,
    id: 2,
    sha256: hashMigrationPair(baselineUp, baselineDown),
  });
  assert.equal(lock.lastMigrationId, 5);
  assert.equal(
    lock.lastMigrationSha256,
    hashMigrationPair(g.read("migrations/000005.up.sql"), g.read("migrations/000005.down.sql")),
  );
  assert.deepEqual(lock.database, modelOf(reliedAfter));
  assertManagedOnly(g);
  const verify = g.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.stdout, "Verified 4 migration(s).\n");
  assert.equal(g.run("generate").stdout, "No schema changes.\n");
  // The compacted baseline document derives the union of its uses; each later document its own.
  const relied = await g.f.record("up", g.f.at(0));
  assert.deepEqual(relied.warnings, []);
  assert.deepEqual(
    relied.sources.map((source) => source.id),
    [2, 3, 4, 5],
  );
  assert.deepEqual(relied.sources[0]!.externals, {
    tables: [g.f.expectTable("users", ["id"], primaryKey)],
  });
  assert.deepEqual(relied.sources[1]!.externals, {});
  assert.deepEqual(relied.sources[2]!.externals, {
    tables: [g.f.expectTable("users", ["email"], uniqueKey)],
  });
  assert.deepEqual(relied.sources[3]!.externals, {});
});

test("mysql: rebased chains derive up and down external reliance from the lock", async (t) => {
  const g = externalGraph(t, reliedGraph);
  g.put("schema.sql", reliedAfter);
  const target = g.snapshot("target");
  assert.equal(g.writeDecisions().status, 0);
  expectDecision(
    g,
    "UndeclaredTable",
    "ALTER TABLE app.child ADD COLUMN note: table app.child is not declared by an earlier statement",
  );
  g.answer({ action: "retarget", target: "kid" });
  const result = g.apply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000003.up.sql from target\nEdited 000003.up.sql as 000004.up.sql: retargeted statement 1\nKept 000004.up.sql as 000005.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  assert.deepEqual(g.snapshot("target"), target);
  // The kept migration keeps its generated bytes, rechained behind the edited one.
  assert.equal(
    body(g.read("migrations/000005.up.sql")),
    `${H}\nCREATE TABLE audit.\`log\` (id INT NOT NULL, PRIMARY KEY (id));\n`,
  );
  assert.equal(
    g.read("migrations/000005.down.sql"),
    `${H}\n-- WARNING: Dropping table audit.log removes all its data.\nALTER TABLE audit.\`log\` ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);\nDROP TABLE audit.\`log\`;`,
  );
  // Up reliance, per document, over the whole rebased chain. The two relying documents are
  // asserted against literal external-table objects, not against models the dialect computed.
  const relied = await g.f.record("up", g.f.at(0));
  assert.deepEqual(relied.warnings, []);
  assert.deepEqual(
    relied.sources.map((source) => source.id),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(relied.sources[0]!.externals, {
    tables: [
      {
        columns: [
          {
            constraints: [{ kind: "NotNull", properties: {} }],
            dataType: { name: "int" },
            key: "id",
            name: "id",
          },
        ],
        constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  });
  assert.deepEqual(relied.sources[1]!.externals, {});
  assert.deepEqual(relied.sources[2]!.externals, {});
  assert.deepEqual(relied.sources[3]!.externals, {
    tables: [
      {
        columns: [
          {
            constraints: [{ kind: "NotNull", properties: {} }],
            dataType: { length: 10, name: "varchar" },
            key: "email",
            name: "email",
          },
        ],
        constraints: [{ kind: "Unique", properties: { columns: ["email"] } }],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  });
  assert.deepEqual(relied.sources[4]!.externals, {});
  // The kept common migration's down re-adds the external foreign key and derives its reliance.
  const down = await g.f.record("down", g.f.at(2));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, {
    tables: [g.f.expectTable("users", ["id"], primaryKey)],
  });
  // The edited migration's down is unavailable and derives nothing.
  const edited = await g.f.record("down", g.f.at(4));
  assert.deepEqual(edited.sources[0]!.down, {
    reason: "rebase edited statements 1 of the up SQL.",
    text: "-- uncutsql-down unavailable: rebase edited statements 1 of the up SQL.\n",
  });
  // The kept migration's down is real SQL and references no external.
  const kept = await g.f.record("down", g.f.at(5));
  const keptScript = kept.sources[0]!.down!;
  assert.ok("sql" in keptScript);
  assert.deepEqual(keptScript.externals, {});
});

test("mysql: ungenerated declaration edits do not alter apply-time declarations", async (t) => {
  const g = externalGraph(t, tableGraph);
  g.put("schema.sql", afterRetarget);
  assert.equal(g.writeDecisions().status, 0);
  g.answer({ action: "retarget", target: "kid" });
  assert.equal(g.apply().status, 0);
  const lock = g.read("migrations/uncutsql.lock.json");
  // The schema file's declaration is edited without a generate run: the lock is untouched.
  g.put("schema.sql", afterRetarget.replace("email VARCHAR(10)", "email VARCHAR(20)"));
  const relied = await g.f.record("up", g.f.at(0));
  assert.deepEqual(relied.warnings, []);
  // Apply-time declarations come from the lock: the derived reliance keeps the locked shape.
  assert.deepEqual(relied.sources[2]!.externals, {
    tables: [g.f.expectTable("users", ["email"], uniqueKey)],
  });
  assert.equal(g.read("migrations/uncutsql.lock.json"), lock);
});

test("mysql: rebase needs no confirmation for an external only the branch lock declares", (t) => {
  const g = externalGraph(t, branchOnlyGraph);
  // The premise of the control: the target's lock declares no external at all.
  assert.equal(JSON.parse(g.read("target/uncutsql.lock.json")).database.externals, undefined);
  g.put("schema.sql", branchOnlyAfter);
  // No --confirm-externals: the branch's lock already declares the external the same way.
  const result = g.rebase();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  const lock = g.f.lock();
  assert.equal(lock.lastMigrationId, 3);
  assert.deepEqual(lock.database, modelOf(branchOnlyAfter));
  assert.deepEqual(
    lock.database.externals!.tables!.map((table) => table.identity),
    [{ name: "users", schema: "auth" }],
  );
  assertManagedOnly(g);
  const verify = g.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.stdout, "Verified 3 migration(s).\n");
  assert.equal(g.run("generate").stdout, "No schema changes.\n");
});

test("mysql: rebase refuses a changed external shape unconfirmed and writes it confirmed", (t) => {
  const g = externalGraph(t, branchOnlyGraph);
  g.put("schema.sql", branchOnlyChanged);
  const before = [g.snapshot("migrations"), g.snapshot("target")];
  // The changed shape is new to both locks, so the rebase refuses without confirmation.
  const refused = g.rebase();
  assert.equal(refused.status, 1);
  assert.equal(
    refused.stderr,
    "New or changed externals need confirmation before they are written to the lock:\n  new table auth.users\nCheck that they match the database, then run rebase with --confirm-externals.\n",
  );
  assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], before);
  assert.ok(!existsSync(join(g.root, "uncutsql.rebase.json")));
  // The explicitly confirmed control succeeds and writes the changed lock model.
  const confirmed = g.rebase("--confirm-externals");
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(
    confirmed.stdout,
    "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  const lock = g.f.lock();
  assert.deepEqual(lock.database, modelOf(branchOnlyChanged));
  assert.deepEqual(
    lock.database.externals!.tables!.map((table) => table.identity),
    [{ name: "users", schema: "auth" }],
  );
  const email = lock.database.externals!.tables![0]!.columns.find(
    (column) => column.key === "email",
  );
  assert.deepEqual(email!.dataType, { length: 20, name: "varchar" });
  assertManagedOnly(g);
  assert.equal(g.run("generate").stdout, "No schema changes.\n");
});

test("mysql: rebase confirmation matches a case-variant external identity exactly", (t) => {
  const g = externalGraph(t, branchOnlyGraph);
  // A case-variant identity no migration references reaches the confirmation gate as a new table.
  g.put("schema.sql", branchOnlyCaseVariant);
  const before = [g.snapshot("migrations"), g.snapshot("target")];
  const refused = g.rebase();
  assert.equal(refused.status, 1);
  assert.equal(
    refused.stderr,
    "New or changed externals need confirmation before they are written to the lock:\n  new table auth.AuditLog\nCheck that they match the database, then run rebase with --confirm-externals.\n",
  );
  assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], before);
  const confirmed = g.rebase("--confirm-externals");
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(
    confirmed.stdout,
    "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nUpdated migrations/uncutsql.lock.json\n",
  );
  const lock = g.f.lock();
  // The identity keeps its exact case-variant spelling, in declaration order.
  assert.deepEqual(
    lock.database.externals!.tables!.map((table) => table.identity),
    [
      { name: "users", schema: "auth" },
      { name: "AuditLog", schema: "auth" },
    ],
  );
  assert.deepEqual(lock.database.externals!.tables![1], {
    columns: [
      {
        constraints: [{ kind: "NotNull", properties: {} }],
        dataType: { name: "int" },
        key: "id",
        name: "id",
      },
    ],
    constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
    identity: { name: "AuditLog", schema: "auth" },
    name: "AuditLog",
    options: {},
  });
  assertManagedOnly(g);
  assert.equal(g.run("verify").stdout, "Verified 3 migration(s).\n");
  assert.equal(g.run("generate").stdout, "No schema changes.\n");
});

test("mysql: the managed-only guard reads parsed identities, not SQL text", () => {
  // Quoted identifiers and the SCHEMA synonym name the external database all the same; the guard
  // must reject every spelling, where the old SQL regex missed the quoted and SCHEMA forms.
  for (const sql of [
    "CREATE TABLE `auth`.`users` (id INT);\n",
    "CREATE TABLE `auth`.users (id INT);\n",
    "CREATE TABLE auth.`users` (id INT);\n",
    "CREATE SCHEMA auth;\n",
    "CREATE SCHEMA `auth`;\n",
    "DROP DATABASE `auth`;\n",
    "ALTER TABLE `auth`.users ADD COLUMN x INT;\n",
    "CREATE INDEX i ON `auth`.users (id);\n",
    "RENAME TABLE app.child TO `auth`.users;\n",
    "DECLARE EXTERNAL TABLE auth.users (id INT);\n",
  ]) {
    assert.throws(() => assertManagedOnlySql(sql, sql), /external/);
  }
  // Control: managed DDL passes, including foreign keys that reference the external table.
  assertManagedOnlySql(
    `${H}\nCREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL, CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id));\n`,
    "managed",
  );
});

test("mysql: rebase fails on malformed schema declarations before any write", (t) => {
  const g = externalGraph(t, branchOnlyGraph);
  const before = [g.snapshot("migrations"), g.snapshot("target")];
  const unchanged = () =>
    assert.deepEqual([g.snapshot("migrations"), g.snapshot("target")], before);

  // A unique key on a column the declaration does not have is a model error, not a change.
  g.put("schema.sql", branchOnlyAfter.replace("email VARCHAR(10) NOT NULL, ", ""));
  const unknownColumn = g.rebase();
  assert.equal(unknownColumn.status, 1);
  assert.equal(
    unknownColumn.stderr,
    "after: A unique key of external table auth.users refers to unknown column email\n",
  );
  unchanged();

  // A syntax-broken declaration fails while the schema is read, naming the file and position.
  g.put(
    "schema.sql",
    branchOnlyAfter.replace(
      "DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));",
      "DECLARE EXTERNAL TABLE auth.users id INT;",
    ),
  );
  const broken = g.rebase();
  assert.equal(broken.status, 1);
  // The CLI reports the schema's realpath, which differs from the temp path on macOS.
  assert.ok(
    broken.stderr.startsWith(
      `${realpathSync(join(g.root, "schema.sql"))}:3:35: Expected "(" at 3:35,`,
    ),
    broken.stderr,
  );
  unchanged();

  // A case-variant declaration the foreign key does not spell the same way is a model error that
  // confirmation cannot bypass.
  g.put("schema.sql", branchOnlyCaseMismatch);
  for (const args of [[], ["--confirm-externals"]]) {
    const mismatch = g.rebase(...args);
    assert.equal(mismatch.status, 1);
    assert.equal(
      mismatch.stderr,
      "after: A foreign key of app.child refers to table auth.users, declared as Users: the spellings differ only by case\n",
    );
    unchanged();
  }
  assert.ok(!existsSync(join(g.root, "uncutsql.rebase.json")));
});

test("mysql: rebase fails on malformed locked external shapes before any write", (t) => {
  // A locked external table without its identity fails the lock decode before any directory write.
  const missingIdentity = externalGraph(t, branchOnlyGraph);
  missingIdentity.put("schema.sql", branchOnlyAfter);
  const lock = JSON.parse(missingIdentity.read("migrations/uncutsql.lock.json"));
  lock.database.externals = { tables: [{ name: "users" }] };
  missingIdentity.put("migrations/uncutsql.lock.json", JSON.stringify(lock, null, 2) + "\n");
  const beforeMissing = [
    missingIdentity.snapshot("migrations"),
    missingIdentity.snapshot("target"),
  ];
  const refused = missingIdentity.rebase();
  assert.equal(refused.status, 1);
  assert.equal(
    refused.stderr,
    "migrations: Invalid lock database: $database.externals.tables[0].identity: expected an object\n",
  );
  assert.deepEqual(
    [missingIdentity.snapshot("migrations"), missingIdentity.snapshot("target")],
    beforeMissing,
  );

  // A wrong-typed externals list fails the same way.
  const wrongType = externalGraph(t, branchOnlyGraph);
  wrongType.put("schema.sql", branchOnlyAfter);
  const other = JSON.parse(wrongType.read("migrations/uncutsql.lock.json"));
  other.database.externals = { tables: "nope" };
  wrongType.put("migrations/uncutsql.lock.json", JSON.stringify(other, null, 2) + "\n");
  const beforeType = [wrongType.snapshot("migrations"), wrongType.snapshot("target")];
  const refusedType = wrongType.rebase();
  assert.equal(refusedType.status, 1);
  assert.equal(
    refusedType.stderr,
    "migrations: Invalid lock database: $database.externals.tables: expected an array\n",
  );
  assert.deepEqual([wrongType.snapshot("migrations"), wrongType.snapshot("target")], beforeType);
});
