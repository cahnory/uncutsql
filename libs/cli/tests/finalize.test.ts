import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { ClassifyFlowsInput, DatabaseSchema } from "@uncutsql/core";
import { classifyFlows, hashMigrationPair, prepareMigrationDecisions } from "@uncutsql/core";

import { verifyGenerated } from "../src/apply.ts";
import { discardDraft, finalizeDraft } from "../src/draft.ts";
import { validateMigrationPair } from "../src/finalize.ts";
import type { MigrationPairText } from "../src/finalize.ts";
import { generateMigration, readBaseline } from "../src/generate.ts";
import { schemaDigest } from "../src/lock.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.
const loaders = {
  postgresql: () => import(new URL("../../postgresql/src/index.ts", import.meta.url).href),
  sqlite: () => import(new URL("../../sqlite/src/index.ts", import.meta.url).href),
};

const schema = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text);";

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: validateMigrationPair`, async () => {
    const { dialect } = (await loaders[name]()) as {
      dialect: Parameters<typeof generateMigration>[0];
    };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-finalize-"));
    try {
      const empty = join(directory, "empty");
      const generated = join(directory, "generated");
      const ast = await Effect.runPromise(dialect.parse(schema) as Effect.Effect<never>);
      const generate = await Effect.runPromise(
        generateMigration(dialect, ast as never, generated) as unknown as Effect.Effect<{
          migrationPath?: string;
        }>,
      );
      const upPath = generate.migrationPath!;
      const downPath = upPath.replace(".up.", ".down.");
      const after = await Effect.runPromise(
        dialect.toDatabaseSchema(ast as never, "after") as Effect.Effect<DatabaseSchema>,
      );
      const generatedPair: MigrationPairText = {
        down: readFileSync(downPath, "utf8"),
        downPath,
        up: readFileSync(upPath, "utf8"),
        upPath,
      };
      const parent = await Effect.runPromise(readBaseline(empty, dialect) as Effect.Effect<never>);
      const validate = (pair: MigrationPairText, expected?: DatabaseSchema) =>
        validateMigrationPair(dialect, empty, parent, pair, expected).pipe(
          Effect.map(({ target }) => target),
        ) as unknown as Effect.Effect<DatabaseSchema, Error>;
      // The generator's header digest is the schema files' schema; finalize's is the replay's.
      const target = await Effect.runPromise(validate(generatedPair, after));
      const good: MigrationPairText = {
        ...generatedPair,
        up: generatedPair.up.replace(/ [a-f0-9]{64}\n/, ` ${schemaDigest(target)}\n`),
      };
      const check = (pair: Partial<MigrationPairText>, expected?: DatabaseSchema) =>
        Effect.runPromise(Effect.result(validate({ ...good, ...pair }, expected)));
      const refused = async (pair: Partial<MigrationPairText>, pattern: RegExp) => {
        const result = await check(pair);
        assert.equal(result._tag, "Failure", "expected a refusal");
        assert.match((result as { failure: Error }).failure.message, pattern);
      };
      const lines = good.up.split("\n");
      const decisions = `-- uncutsql-decisions: {"decisions":[],"version":1}`;

      const ok = await check({});
      assert.equal(ok._tag, "Success", JSON.stringify(ok));
      assert.equal(
        (await check({ up: generatedPair.up }, after))._tag,
        "Success",
        "the pair as generated",
      );
      // A generated pair whose header names another schema than the one it was generated for.
      const wrong = await check({ up: generatedPair.up }, { ...after, tables: [] });
      assert.equal(wrong._tag, "Failure");
      assert.match((wrong as { failure: Error }).failure.message, /does not reach the schema/);

      // `verify` only warns about a statement that does not parse.
      await refused({ up: `${good.up}SELEKT nothing;\n` }, /000001\.up\.sql(:\d+)?: /);

      const other = lines[0]!.replace(/ [a-f0-9]{64}$/, ` ${"0".repeat(64)}`);
      await refused(
        { up: [other, ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: the up does not reach the schema of its chain header.*TableAdded/s,
      );

      await refused(
        { down: `${good.down}${name === "sqlite" ? "" : ""}CREATE TABLE extra (id integer);\n` },
        /000001\.down\.sql: the down does not return to the parent schema: .*TableAdded/s,
      );

      await refused(
        {
          up: [lines[0], decisions, ...lines.slice(1, 3), decisions, ...lines.slice(3)].join("\n"),
        },
        /000001\.up\.sql: decisions lines 2 and 5; delete them and rerun `finalize --write-decisions`/,
      );
      await refused(
        { up: [lines[0], lines[1], decisions, ...lines.slice(2)].join("\n") },
        /000001\.up\.sql: decisions line on line 3, expected on line 2/,
      );
      await refused(
        { down: `-- note\n${decisions}\n${good.down}` },
        /000001\.down\.sql: decisions line on line 2, expected on line 1/,
      );
      await refused(
        { up: [lines[0], lines[0], ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: chain header on lines 1 and 2/,
      );
      await refused({ up: lines.slice(1).join("\n") }, /invalid migration chain header/);

      // A decisions line that does not validate against the parent and the reached schema.
      await refused(
        { up: [lines[0], decisions, ...lines.slice(1)].join("\n") },
        /000001\.up\.sql: line 2: Stale migration decisions/,
      );
      await refused(
        { up: [lines[0], "-- uncutsql-decisions: {nope", ...lines.slice(1)].join("\n") },
        /line 2: the decisions line is not valid JSON/,
      );

      // The unavailable-down record needs no return to the parent.
      assert.equal(
        (await check({ down: "-- uncutsql-down unavailable: by hand\n" }))._tag,
        "Success",
      );
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
}

test("postgresql: a chain whose second migration changes a function body passes validation and verify", async () => {
  const { dialect } = (await loaders.postgresql()) as {
    dialect: Parameters<typeof generateMigration>[0];
  };
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-finalize-"));
  const functionSql = (body: string) =>
    `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS '${body}';`;
  const run = <T>(effect: unknown) => Effect.runPromise(effect as Effect.Effect<T, Error>);
  const parse = (sql: string) => run<never>(dialect.parse(sql));
  try {
    await run(generateMigration(dialect, await parse(functionSql("SELECT a")), directory));
    const parent = await run<never>(readBaseline(directory, dialect));
    const second = await run<{ migrationPath?: string }>(
      generateMigration(dialect, await parse(functionSql("SELECT a + 1")), directory),
    );
    const upPath = second.migrationPath!;
    const downPath = upPath.replace(".up.", ".down.");
    assert.match(readFileSync(upPath, "utf8"), /CREATE OR REPLACE FUNCTION/);
    // Finalize's call: no generated schema, the header digest is the replay's.
    await run(
      validateMigrationPair(dialect, directory, parent, {
        down: readFileSync(downPath, "utf8"),
        downPath,
        up: readFileSync(upPath, "utf8"),
        upPath,
      }),
    );
    const verified = await run<{ count: number }>(verifyGenerated(directory, dialect));
    assert.equal(verified.count, 2);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

type AnyDialect = Parameters<typeof generateMigration>[0];
const run = <T>(effect: unknown) => Effect.runPromise(effect as Effect.Effect<T, Error>);
const fails = async (effect: unknown, pattern: RegExp) => {
  const result = await Effect.runPromise(Effect.result(effect as Effect.Effect<unknown, Error>));
  assert.equal(result._tag, "Failure", "expected a refusal");
  assert.match((result as { failure: Error }).failure.message, pattern);
};

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: drafts are generated, finalized and discarded`, async () => {
    const { dialect } = (await loaders[name]()) as { dialect: AnyDialect };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-draft-"));
    const parse = (sql: string) => run<never>(dialect.parse(sql));
    const draft = (ast: never) =>
      generateMigration(dialect, ast, directory, undefined, undefined, undefined, true);
    const path = (file: string) => join(directory, file);
    const exists = (file: string) => existsSync(path(file));
    const draftFiles = ["draft.up.sql", "draft.down.sql"];
    try {
      await run(generateMigration(dialect, await parse(schema), directory));
      const second = await parse(`${schema}\nCREATE TABLE b (id integer NOT NULL PRIMARY KEY);`);
      const made = await run<{ draftPaths?: string[]; lockPath?: string }>(draft(second));
      assert.deepEqual(made.draftPaths, draftFiles.map(path));
      assert.equal(exists("000002.up.sql"), false);
      const original = draftFiles.map((file) => readFileSync(path(file), "utf8")) as [
        string,
        string,
      ];
      assert.match(original[0], /^-- uncutsql-chain v1 [a-f0-9]{64} [a-f0-9]{64}\n/);

      // Generate refuses to overwrite a draft, in every mode that writes.
      await fails(draft(second), /A draft exists \(.*draft\.up\.sql\): finalize or discard/);
      await fails(
        generateMigration(dialect, second, directory),
        /A draft exists \(.*draft\.up\.sql\): finalize or discard/,
      );
      assert.deepEqual(
        draftFiles.map((file) => readFileSync(path(file), "utf8")),
        original,
      );

      // A half draft is refused, naming the present file.
      rmSync(path("draft.down.sql"));
      await fails(finalizeDraft(dialect, directory), /Incomplete draft.*only .*draft\.up\.sql/s);
      writeFileSync(path("draft.down.sql"), original[1]);

      // Statements the dialect does not parse, or that cannot run in the transaction.
      const edit = (up: string, down = original[1]) => {
        writeFileSync(path("draft.up.sql"), up);
        writeFileSync(path("draft.down.sql"), down);
      };
      edit(`${original[0]}SELEKT nothing;\n`);
      await fails(finalizeDraft(dialect, directory), /draft\.up\.sql(:\d+)?: /);
      if (name === "postgresql") {
        edit(original[0].replace(/COMMIT;/, "CREATE INDEX CONCURRENTLY b_id ON b (id);\nCOMMIT;"));
        await fails(finalizeDraft(dialect, directory), /CONCURRENTLY/i);
      }
      // Up that does not reach the header's schema.
      edit(original[0].replace(/CREATE TABLE [^;]*\bb\b[^;]*;/, "CREATE TABLE c (id integer);"));
      await fails(finalizeDraft(dialect, directory), /does not reach the schema of its chain/);
      // Two decisions lines, naming both.
      const lines = original[0].split("\n");
      const decisions = `-- uncutsql-decisions: {"decisions":[],"version":1}`;
      edit([lines[0], decisions, decisions, ...lines.slice(1)].join("\n"));
      await fails(finalizeDraft(dialect, directory), /decisions lines 2 and 3/);
      // A draft whose parent is not in the history is refused.
      const parent = "a".repeat(64);
      edit(original[0].replace(/^(-- uncutsql-chain v1 )[a-f0-9]{64}/, `$1${parent}`));
      await fails(
        finalizeDraft(dialect, directory),
        /its parent aaaaaaaaaaaa is not in the migration history\. Regenerate the draft/,
      );
      assert.equal(exists("000002.up.sql"), false);

      // A hand-tuned plan reaching the same schema is finalized.
      const tuned = original[0].replace(
        /COMMIT;/,
        "CREATE INDEX tuned ON b (id);\nDROP INDEX tuned;\nCOMMIT;",
      );
      edit(tuned);
      const done = await run<{ lockPath: string; migrationPath: string }>(
        finalizeDraft(dialect, directory),
      );
      assert.equal(done.migrationPath, path("000002.up.sql"));
      assert.equal(readFileSync(done.migrationPath, "utf8"), tuned);
      for (const file of [...draftFiles, "draft.decisions.json"]) {
        assert.equal(exists(file), false, file);
      }
      assert.equal((await run<{ count: number }>(verifyGenerated(directory, dialect))).count, 2);

      // An interrupted finalize leaves a finalized migration and a stale draft.
      edit(original[0]);
      await fails(finalizeDraft(dialect, directory), /stale draft/);
      writeFileSync(path("draft.decisions.json"), "{}");
      assert.equal((await run<string[]>(discardDraft(directory))).length, 3);
      for (const file of [...draftFiles, "draft.decisions.json"]) {
        assert.equal(exists(file), false, file);
      }
      assert.deepEqual(await run<string[]>(discardDraft(directory)), []);
      assert.equal((await run<{ count: number }>(verifyGenerated(directory, dialect))).count, 2);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
}

// ADR 0045 Decision 2, "Empty draft".
for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: generate --draft without a structural change writes the empty draft`, async () => {
    const { dialect } = (await loaders[name]()) as { dialect: AnyDialect };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-empty-draft-"));
    const path = (file: string) => join(directory, file);
    const read = (file: string) => readFileSync(path(file), "utf8");
    try {
      const ast = await run<never>(dialect.parse(schema));
      const draft = () =>
        generateMigration(dialect, ast, directory, undefined, undefined, undefined, true);
      await run(generateMigration(dialect, ast, directory));

      // Without --draft, no change writes nothing.
      assert.deepEqual(await run(generateMigration(dialect, ast, directory)), {});
      assert.equal(existsSync(path("draft.up.sql")), false);
      assert.equal(existsSync(path("000002.up.sql")), false);

      for (const [id, statement] of [
        [2, undefined],
        [3, "INSERT INTO a (id) VALUES (1);"],
      ] as const) {
        const parent = JSON.parse(read("uncutsql.lock.json")).lastMigrationSha256;
        await run(draft());
        const [header, ...body] = read("draft.up.sql").split("\n");
        assert.match(header!, new RegExp(`^-- uncutsql-chain v1 ${parent} [a-f0-9]{64}$`));
        assert.equal(body.join("\n"), "BEGIN;\nCOMMIT;\n");
        assert.equal(read("draft.down.sql"), "BEGIN;\nCOMMIT;");
        if (statement !== undefined) {
          addStatement(path("draft.up.sql"), statement);
        }
        const up = read("draft.up.sql");
        await run(finalizeDraft(dialect, directory));
        assert.equal(read(`00000${id}.up.sql`), up);
        assert.equal(JSON.parse(read("uncutsql.lock.json")).lastMigrationId, id);
        assert.equal(existsSync(path("draft.up.sql")), false);
        assert.equal((await run<{ count: number }>(verifyGenerated(directory, dialect))).count, id);
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test(`${name}: without a change, generate and migration print no SQL`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncutsql-no-change-"));
    try {
      const cmd = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      writeFileSync(
        join(cwd, "uncutsql.config.json"),
        JSON.stringify({
          dialect: name === "sqlite" ? sqliteDialect : postgresqlDialect,
          schema: "schema.sql",
        }),
      );
      writeFileSync(join(cwd, "schema.sql"), schema);
      assert.equal(cmd("generate").status, 0);
      let result = cmd("generate");
      assert.equal(result.stdout, "No schema changes.\n", result.stderr);
      assert.equal(existsSync(join(cwd, "migrations/000002.up.sql")), false);
      result = cmd("migration", "schema.sql", "schema.sql");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const sqliteDialect = new URL("../../sqlite/src/index.ts", import.meta.url).href;
const sqliteDriver = new URL("../../sqlite-driver/src/index.ts", import.meta.url).href;
const postgresqlDialect = new URL("../../postgresql/src/index.ts", import.meta.url).href;

// The SQLite driver needs `DatabaseSync.setAuthorizer`, which Node.js has since 24.10.
const withSqliteDriver =
  typeof DatabaseSync.prototype.setAuthorizer === "function"
    ? {}
    : { skip: "the SQLite driver needs Node.js 24.10 or later" };

test("sqlite: the draft, finalize and discard commands, then apply", withSqliteDriver, () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-draft-cli-"));
  try {
    const cmd = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    const path = (file: string) => join(cwd, file);
    writeFileSync(
      path("uncutsql.config.json"),
      JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
    );
    writeFileSync(path("schema.sql"), schema);
    let result = cmd("generate");
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(path("schema.sql"), `${schema}\nCREATE TABLE b (id integer NOT NULL);`);
    result = cmd("generate", "--draft");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /draft\.up\.sql.*draft\.down\.sql.*uncutsql finalize/s);
    result = cmd("generate");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /A draft exists \(.*draft\.up\.sql\): finalize or discard/);
    result = cmd("discard");
    assert.match(result.stdout, /Removed .*draft\.up\.sql/);
    assert.equal(existsSync(path("migrations/draft.down.sql")), false);
    assert.equal(cmd("discard").stdout.trim(), "No draft.");
    assert.equal(cmd("generate", "--draft").status, 0);
    result = cmd("finalize");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Finalized .*000002\.up\.sql\nUpdated .*uncutsql\.lock\.json/);
    result = cmd("apply", "target.sqlite");
    assert.equal(result.status, 0, result.stderr);
    const db = new DatabaseSync(path("target.sqlite"));
    try {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'b'").get());
    } finally {
      db.close();
    }
    // The empty draft is finalized and applies too.
    result = cmd("generate", "--draft");
    assert.match(result.stdout, /Drafted .*draft\.up\.sql/, result.stderr);
    assert.equal(cmd("finalize").status, 0);
    result = cmd("apply", "target.sqlite");
    assert.equal(result.stdout, "Applied 000003.up.sql.\n", result.stderr);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("postgresql: generate --draft refuses a diff that adds or changes externals", () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-draft-externals-"));
  try {
    writeFileSync(
      join(cwd, "uncutsql.config.json"),
      JSON.stringify({ dialect: postgresqlDialect, schema: "schema.sql" }),
    );
    writeFileSync(
      join(cwd, "schema.sql"),
      "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);\nCREATE TABLE posts (author uuid REFERENCES auth.users (id));",
    );
    const result = spawnSync(process.execPath, [cli, "generate", "--draft"], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /cannot add or change externals[\s\S]*new table auth\.users/);
    assert.match(result.stderr, /without --draft first/);
    assert.equal(existsSync(join(cwd, "migrations/draft.up.sql")), false);
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

/** A PostgreSQL project whose change from `before` to `after` is drafted with `migrate`. */
const withMigrateDraft = (
  before: string,
  after: string,
  body: (project: {
    readonly cmd: (...args: string[]) => SpawnSyncReturns<string>;
    readonly draft: string;
    /** Writes `statements` at the end of the Fill phase. */
    readonly fill: (statements: string) => void;
    /** What the drafting `generate` printed. */
    readonly output: string;
    readonly read: (file: string) => string;
    readonly succeed: (...args: string[]) => void;
    readonly write: (file: string, value: string) => void;
  }) => void,
  /** Without `migrate`, the change asks no question and is drafted with `--draft`. */
  { migrate = true, name = "postgresql" }: { migrate?: boolean; name?: string } = {},
) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-draft-migrate-"));
  try {
    const path = (file: string) => join(cwd, file);
    const read = (file: string) => readFileSync(path(file), "utf8");
    const write = (file: string, value: string) => writeFileSync(path(file), value);
    const cmd = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    const succeed = (...args: string[]) => {
      const result = cmd(...args);
      assert.equal(result.status, 0, result.stderr);
    };
    write(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: name === "sqlite" ? sqliteDialect : postgresqlDialect,
        schema: "schema.sql",
      }),
    );
    write("schema.sql", before);
    succeed("generate");
    write("schema.sql", after);
    if (migrate) {
      succeed("generate", "--write-decisions", "choices.json");
      const document = JSON.parse(read("choices.json"));
      for (const item of document.decisions) {
        item.resolution = { action: "migrate" };
      }
      write("choices.json", JSON.stringify(document));
    }
    const generated = cmd("generate", ...(migrate ? ["--decisions", "choices.json"] : ["--draft"]));
    assert.equal(generated.status, 0, generated.stderr);
    const draft = read("migrations/draft.up.sql");
    const fill = (statements: string) =>
      write(
        "migrations/draft.up.sql",
        draft.replace(/^-- Contract$/m, () => `${statements}\n-- Contract`),
      );
    body({ cmd, draft, fill, output: generated.stdout, read, succeed, write });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
};

/** Fills up and the mirrored down (ADR 0047 Decision 6), accepts every question and finalizes. */
const finalizeFilled = (
  { fill, read, succeed, write }: Parameters<Parameters<typeof withMigrateDraft>[2]>[0],
  upFill: string,
  downFill: string,
) => {
  fill(upFill);
  write(
    "migrations/draft.down.sql",
    read("migrations/draft.down.sql").replace(/^-- Contract$/m, () => `${downFill}\n-- Contract`),
  );
  // The fill overwrites every row of the new column, which finalize asks about (ADR 0046).
  succeed("finalize", "--write-decisions");
  write(
    "migrations/draft.decisions.json",
    read("migrations/draft.decisions.json").replaceAll(
      '{"action":"pending"}',
      '{"action":"accept"}',
    ),
  );
  succeed("finalize");
};

const mood = (labels: string) => `CREATE TYPE mood AS ENUM (${labels});`;

for (const item of [
  {
    after: "CREATE TABLE t (id integer, total integer NOT NULL);",
    answered: "answered migrate",
    before: "CREATE TABLE t (id integer, total numeric NOT NULL);",
    column: "total",
    downFill: "UPDATE public.t SET total = __uncutsql_old_total;",
    fill: "UPDATE public.t SET total = floor(__uncutsql_old_total)::integer;",
    name: "retype",
    subject: "public.t.total (type change, migrate)",
  },
  {
    after: `${mood("'ok', 'meh'")} CREATE TABLE t (id integer, state mood NOT NULL);`,
    // The answer is about the enum label, not the column.
    answered: "no answer",
    before: `${mood("'ok', 'sad'")} CREATE TABLE t (id integer, state mood NOT NULL);`,
    column: "state",
    downFill:
      "UPDATE public.t SET state = (CASE __uncutsql_old_state::text WHEN 'meh' THEN 'sad' ELSE __uncutsql_old_state::text END)::public.mood;",
    fill: "UPDATE public.t SET state = (CASE __uncutsql_old_state::text WHEN 'sad' THEN 'meh' ELSE __uncutsql_old_state::text END)::public.mood;",
    name: "enum rebuild",
    subject: 'enum public.mood value "sad" (removed, migrate)',
  },
]) {
  test(`postgresql: finalize accepts a filled ${item.name} draft and refuses it unfilled`, () => {
    withMigrateDraft(item.before, item.after, (project) => {
      const { cmd, draft, output, read } = project;
      assert.ok(output.includes(item.subject), output);
      const old = `__uncutsql_old_${item.column}`;
      assert.ok(draft.includes(`\n-- public.t.${old} still holds the old values.\n`), draft);

      const unfilled = cmd("finalize");
      assert.equal(unfilled.status, 1, unfilled.stdout);
      assert.ok(
        unfilled.stderr.includes(
          `drops public.t.${item.column} (${item.answered}), but no surviving column's content reads it`,
        ),
        unfilled.stderr,
      );

      finalizeFilled(project, item.fill, item.downFill);
      assert.ok(read("migrations/000002.up.sql").includes(`DROP COLUMN ${old};`));
    });
  });
}

// A primary key or identity column must not make the up's decisions line look stale.
for (const item of [
  {
    after: "CREATE TABLE t (id integer PRIMARY KEY, total integer NOT NULL);",
    before: "CREATE TABLE t (id integer PRIMARY KEY, total numeric NOT NULL);",
    downFill: "UPDATE public.t SET total = __uncutsql_old_total;",
    fill: "UPDATE public.t SET total = floor(__uncutsql_old_total)::integer;",
    name: "retype with a primary key",
  },
  {
    after: "CREATE TABLE t (id integer PRIMARY KEY, first text NOT NULL, last text NOT NULL);",
    before: "CREATE TABLE t (id integer PRIMARY KEY, name text NOT NULL);",
    downFill: "UPDATE public.t SET name = first || ' ' || last;",
    fill: "UPDATE public.t SET first = split_part(name, ' ', 1), last = split_part(name, ' ', 2);",
    name: "column split with a primary key",
  },
  {
    after: "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY, total integer NOT NULL);",
    before: "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY, total numeric NOT NULL);",
    downFill: "UPDATE public.t SET total = __uncutsql_old_total;",
    fill: "UPDATE public.t SET total = floor(__uncutsql_old_total)::integer;",
    name: "retype with an identity column",
  },
]) {
  test(`postgresql: finalize accepts a filled ${item.name}`, () => {
    withMigrateDraft(item.before, item.after, (project) => {
      finalizeFilled(project, item.fill, item.downFill);
      assert.ok(project.read("migrations/000002.up.sql").includes("-- Contract"));
    });
  });
}

// ADR 0047 Decision 6: the down restores the parent's order by tail re-creation.
test("postgresql: finalize accepts a filled mirrored down whose copies are plumbing", async () => {
  const table = (columns: string) => `CREATE TABLE t (${columns});`;
  const before = table("id integer, total numeric NOT NULL, note text");
  const after = table("id integer, note text, total integer NOT NULL");
  const { dialect } = (await loaders.postgresql()) as { dialect: any };
  const model = (sql: string) =>
    Effect.runSync(
      Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema) as Effect.Effect<DatabaseSchema>,
    );
  withMigrateDraft(before, after, ({ draft, fill, read, succeed, write }) => {
    const down = read("migrations/draft.down.sql");
    assert.match(down, /ADD COLUMN note TEXT GENERATED ALWAYS AS \(__uncutsql_old_note\) STORED;/);
    /** The statements of down that `generate` would not call plumbing. */
    const authored = (sql: string) => {
      const documents = [before, draft, sql].map((text) => Effect.runSync(dialect.parse(text)));
      const flows = Effect.runSync(
        dialect.toDataFlow(dialect.combineSchemas(documents)) as Effect.Effect<
          ClassifyFlowsInput["flows"]
        >,
      );
      return classifyFlows({
        after: model(before),
        before: model(after),
        decisions: [],
        flows: flows.filter((flow) => flow.document === 2),
        typeChange: dialect.typeChange,
      }).filter((item) => item.class === "authored").length;
    };
    assert.equal(authored(down), 0);
    const filled = down.replace(
      /^-- Contract$/m,
      "UPDATE public.t SET total = __uncutsql_old_total;\n-- Contract",
    );
    assert.equal(authored(filled), 1);

    fill("UPDATE public.t SET total = floor(__uncutsql_old_total)::integer;");
    write("migrations/draft.down.sql", filled);
    succeed("finalize", "--write-decisions");
    write(
      "migrations/draft.decisions.json",
      read("migrations/draft.decisions.json").replaceAll(
        '{"action":"pending"}',
        '{"action":"accept"}',
      ),
    );
    succeed("finalize");
    assert.match(read("migrations/000002.down.sql"), /DROP COLUMN __uncutsql_old_note;/);
  });
});

test("postgresql: finalize refuses a backfill of a label that ADD VALUE adds", () => {
  withMigrateDraft(
    `${mood("'ok'")} CREATE TABLE t (note text, state mood);`,
    `${mood("'ok', 'sad'")} CREATE TABLE t (state mood);`,
    ({ cmd, draft, fill }) => {
      assert.match(draft, /ADD VALUE 'sad'/);
      fill("UPDATE public.t SET state = 'sad';");
      const refused = cmd("finalize");
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /Rebuild the type instead/);
    },
  );
});

// ADR 0048 Decision 7: the checks on the net flow, whose risks are finalize questions.
for (const name of ["sqlite", "postgresql"] as const) {
  const namespace = name === "sqlite" ? "main" : "public";
  const tables =
    "CREATE TABLE a (id integer, label text); CREATE TABLE b (id integer, label text);";
  /** The up questions that `finalize --write-decisions` lists, without their statement text. */
  const asked = (succeed: (...args: string[]) => void, read: (file: string) => string) => {
    succeed("finalize", "--write-decisions");
    const { decisions } = JSON.parse(read("migrations/draft.decisions.json")) as {
      decisions: { file: string; question: string }[];
    };
    return decisions.map(({ file, question }) => {
      assert.equal(file, "up");
      return question.replace(/^statement \d+ of draft\.up\.sql \(`[^`]*`\) /, "");
    });
  };

  test(`${name}: finalize refuses a fill into a column the draft drops later`, () => {
    withMigrateDraft(
      "CREATE TABLE t (id integer, a text, c text);",
      "CREATE TABLE t (id integer, b text);",
      ({ cmd, fill }) => {
        // `c` is carried into `b`; `a` only into `c`, after `b` has read it.
        fill("UPDATE t SET b = c;\nUPDATE t SET c = a;");
        const refused = cmd("finalize");
        assert.equal(refused.status, 1, refused.stdout);
        assert.match(
          refused.stderr,
          /draft\.up\.sql: statement \d+ drops .*no surviving column's content reads (it|main\.t\.a)/,
        );
      },
      { name },
    );
  });

  test(`${name}: finalize asks about the rows an authored copy filters out`, () => {
    if (name === "sqlite") {
      withMigrateDraft(
        "CREATE TABLE t (id integer, label text);",
        "CREATE TABLE t (id integer, label text NOT NULL);",
        ({ draft, read, succeed, write }) => {
          const filtered = draft.replace(
            /^(INSERT OR ROLLBACK INTO "main"\."__uncutsql_rebuild\w*".* FROM "main"\."t");$/m,
            `$1 WHERE "label" IS NOT NULL;`,
          );
          assert.notEqual(filtered, draft, draft);
          write("migrations/draft.up.sql", filtered);
          const questions = asked(succeed, read);
          assert.equal(questions.length, 1, questions.join("\n"));
          assert.match(questions[0]!, /copies only the rows of `main\.t` matching its condition$/);
        },
        { migrate: false, name },
      );
      return;
    }
    withMigrateDraft(
      tables,
      tables,
      ({ draft, read, succeed, write }) => {
        write(
          "migrations/draft.up.sql",
          draft.replace(
            "COMMIT;",
            "INSERT INTO b (id, label) SELECT id, label FROM a WHERE id > 0;\nCOMMIT;",
          ),
        );
        assert.deepEqual(asked(succeed, read), [
          "copies only the rows of `public.a` matching its condition",
        ]);
      },
      { migrate: false, name },
    );
  });

  test(`${name}: finalize asks one question about an update of a kept column`, () => {
    withMigrateDraft(
      tables,
      tables,
      ({ draft, read, succeed, write }) => {
        write(
          "migrations/draft.up.sql",
          draft.replace("COMMIT;", "UPDATE a SET label = lower(label);\nCOMMIT;"),
        );
        assert.deepEqual(asked(succeed, read), [
          `overwrites \`${namespace}.a.label\` on every row; it also changes \`${namespace}.a.label\`, which the schema change keeps as \`${namespace}.a.label\``,
        ]);
      },
      { migrate: false, name },
    );
  });
}

// ADR 0046 Decision 2.3: finalize refuses a draft holding a data statement in an experimental
// dialect. The draft is generated, then an authored INSERT is appended to draft.up.sql.
const experimentalDialects = {
  duckdb: new URL("../../duckdb/src/index.ts", import.meta.url).href,
  mysql: new URL("../../mysql/src/index.ts", import.meta.url).href,
};

for (const [name, dialect] of Object.entries(experimentalDialects)) {
  test(`${name}: finalize refuses a draft holding an authored INSERT`, () => {
    const cwd = mkdtempSync(join(tmpdir(), `uncutsql-experimental-${name}-`));
    try {
      const cmd = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
      const path = (file: string) => join(cwd, file);
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({ dialect, experimentalDialect: name, schema: "schema.sql" }),
      );
      writeFileSync(path("schema.sql"), schema);
      let result = cmd("generate");
      assert.equal(result.status, 0, result.stderr);
      // Without a structural change, an experimental dialect has no draft to write.
      result = cmd("generate", "--draft");
      assert.equal(result.status, 1, result.stdout);
      assert.ok(
        result.stderr.includes(
          `data statements are not supported yet for ${name}: a draft without a structural change has nothing to hold.`,
        ),
        result.stderr,
      );
      assert.equal(existsSync(path("migrations/draft.up.sql")), false);
      assert.equal(existsSync(path("migrations/draft.down.sql")), false);
      writeFileSync(path("schema.sql"), `${schema}\nCREATE TABLE b (id integer NOT NULL);`);
      result = cmd("generate", "--draft");
      assert.equal(result.status, 0, result.stderr);
      appendFileSync(path("migrations/draft.up.sql"), "INSERT INTO a (id) SELECT id FROM b;\n");
      result = cmd("finalize");
      assert.equal(result.status, 1, result.stdout);
      assert.equal(existsSync(path("migrations/000002.up.sql")), false);
      assert.equal(existsSync(path("migrations/draft.up.sql")), true);
      if (name === "duckdb") {
        assert.match(
          result.stderr,
          /draft\.up\.sql: statement \d+: data statements are not supported yet for duckdb/,
        );
      } else {
        // MySQL parses no data statement: strict replay refuses it as unparsed.
        assert.match(result.stderr, /draft\.up\.sql:\d+: /);
        assert.doesNotMatch(result.stderr, /data statements are not supported yet/);
      }
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  });
}

/** Writes `statement` inside the transaction, before its last COMMIT when there is one. */
const addStatement = (file: string, statement: string) => {
  const sql = readFileSync(file, "utf8");
  const commit = sql.lastIndexOf("COMMIT;");
  writeFileSync(
    file,
    commit < 0
      ? `${sql}${statement}\n`
      : `${sql.slice(0, commit)}${statement}\n${sql.slice(commit)}`,
  );
};

/**
 * `main` at migration 1 (`base`) with a draft reaching `drafted`, then a migration 2 reaching
 * `pulled`, pulled in from `other`. The statements are handwritten into the draft and into the
 * pulled migration.
 */
const staleDraft = async (
  dialect: AnyDialect,
  directory: string,
  schemas: { base: string; drafted: string; pulled: string },
  statements: { draft?: string | undefined; pulled?: string } = {},
) => {
  const path = (...file: string[]) => join(directory, ...file);
  const parse = (sql: string) => run<never>(dialect.parse(sql));
  rmSync(directory, { force: true, recursive: true });
  await run(generateMigration(dialect, await parse(schemas.base), path("main")));
  cpSync(path("main"), path("other"), { recursive: true });
  await run(
    generateMigration(
      dialect,
      await parse(schemas.drafted),
      path("main"),
      undefined,
      undefined,
      undefined,
      true,
    ),
  );
  await run(generateMigration(dialect, await parse(schemas.pulled), path("other")));
  if (statements.draft !== undefined) {
    addStatement(path("main", "draft.up.sql"), statements.draft);
  }
  if (statements.pulled !== undefined) {
    addStatement(path("other", "000002.up.sql"), statements.pulled);
    const lock = JSON.parse(readFileSync(path("other", "uncutsql.lock.json"), "utf8"));
    lock.lastMigrationSha256 = hashMigrationPair(
      readFileSync(path("other", "000002.up.sql"), "utf8"),
      readFileSync(path("other", "000002.down.sql"), "utf8"),
    );
    writeFileSync(path("other", "uncutsql.lock.json"), JSON.stringify(lock));
  }
  for (const file of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
    cpSync(path("other", file), path("main", file));
  }
};

// ADR 0045 Decision 7: a stale draft is re-parented when what came after its parent touched none
// of its data tables.
for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: a stale draft is re-parented, or stops on a shared table`, async () => {
    const { dialect } = (await loaders[name]()) as { dialect: AnyDialect };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-stale-"));
    const path = (...file: string[]) => join(directory, ...file);
    const table = (extra: string, ...names: string[]) =>
      [
        `CREATE TABLE a (id integer${extra});`,
        ...names.map((n) => `CREATE TABLE ${n} (id integer);`),
      ].join("\n");
    /** The draft adds b. */
    const stale = (pulled: string, draft?: string) =>
      staleDraft(
        dialect,
        directory,
        { base: table(""), drafted: table("", "b"), pulled },
        { draft },
      );
    try {
      // Without data statements, the draft is disjoint from anything.
      await stale(table("", "c"));
      const done = await run<{ migrationPath: string }>(finalizeDraft(dialect, path("main")));
      const sql = readFileSync(done.migrationPath, "utf8");
      const lines = sql.split("\n", 1)[0]!.split(" ");
      assert.equal(done.migrationPath, path("main", "000003.up.sql"));
      assert.equal(
        lines[3],
        hashMigrationPair(
          readFileSync(path("main", "000002.up.sql"), "utf8"),
          readFileSync(path("main", "000002.down.sql"), "utf8"),
        ),
      );
      assert.equal((await run<{ count: number }>(verifyGenerated(path("main"), dialect))).count, 3);

      // A data statement on a table that the pulled migration did not touch.
      await stale(table("", "c"), "INSERT INTO b (id) VALUES (1);");
      await run(finalizeDraft(dialect, path("main")));
      assert.equal((await run<{ count: number }>(verifyGenerated(path("main"), dialect))).count, 3);

      // A shared table stops finalize and leaves the draft.
      await stale(table(", x integer"), "INSERT INTO a (id) VALUES (1);");
      await fails(
        finalizeDraft(dialect, path("main")),
        /stale draft holding data statements.*shared tables: [\w".]*\ba\b/,
      );
      assert.equal(existsSync(path("main", "draft.up.sql")), true);
      assert.equal(existsSync(path("main", "000003.up.sql")), false);

      // The same draft without the data statement is re-parented.
      await stale(table(", x integer"));
      await run(finalizeDraft(dialect, path("main")));
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
}

test("sqlite: a stale draft stops on an unresolved statement on either side", async () => {
  const { dialect } = (await loaders.sqlite()) as { dialect: AnyDialect };
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-stale-unresolved-"));
  const path = (...file: string[]) => join(directory, ...file);
  // A write to a view (whose triggers write elsewhere) counts as every table.
  const base = [
    "CREATE TABLE a (id integer);",
    "CREATE VIEW v AS SELECT id FROM a;",
    "CREATE TRIGGER v_insert INSTEAD OF INSERT ON v BEGIN INSERT INTO a (id) VALUES (new.id); END;",
  ].join("\n");
  const schemas = {
    base,
    drafted: `${base}\nCREATE TABLE b (id integer);`,
    pulled: `${base}\nCREATE TABLE c (id integer);`,
  };
  const intoView = "INSERT INTO v (id) VALUES (1);";
  try {
    for (const statements of [
      { draft: intoView },
      { draft: "INSERT INTO b (id) VALUES (1);", pulled: intoView },
    ]) {
      await staleDraft(dialect, directory, schemas, statements);
      await fails(
        finalizeDraft(dialect, path("main")),
        /stale draft holding data statements.*unresolved statements \(count as every table\)/,
      );
      assert.equal(existsSync(path("main", "draft.up.sql")), true);
      assert.equal(existsSync(path("main", "000003.up.sql")), false);
    }
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

// ADR 0050 Decision 5.2: a stale draft sharing data tables with the later migrations is regenerated
// over the tip, with its authored statements carried.
for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: a stale draft is regenerated with its data statements, or refused`, async () => {
    const { dialect } = (await loaders[name]()) as { dialect: AnyDialect };
    const directory = mkdtempSync(join(tmpdir(), "uncutsql-carry-draft-"));
    const path = (...file: string[]) => join(directory, ...file);
    const table = (...columns: string[]) =>
      `CREATE TABLE a (${["id integer NOT NULL PRIMARY KEY", "name text", ...columns].join(", ")});`;
    const model = async (sql: string) =>
      run<DatabaseSchema>(dialect.toDatabaseSchema(await run<never>(dialect.parse(sql)), "after"));
    const schemas = {
      base: table(),
      drafted: table("slug text"),
      pulled: table("x integer"),
    };
    const fill = "UPDATE a SET slug = name;";
    const merged = table("x integer", "slug text");
    const finalize = async (sources: string, using: AnyDialect = dialect) =>
      finalizeDraft(
        using,
        path("main"),
        undefined,
        Effect.succeed(await model(sources)),
      ) as unknown;
    const untouched = () => {
      assert.equal(existsSync(path("main", "000003.up.sql")), false);
      assert.match(readFileSync(path("main", "draft.up.sql"), "utf8"), /UPDATE a SET/);
    };
    const finalized = async (statement: string) => {
      const sql = readFileSync(path("main", "000003.up.sql"), "utf8");
      assert.equal(sql.split(statement).length, 2, sql);
      assert.ok(sql.indexOf("-- Expand") < sql.indexOf(statement), sql);
      assert.ok(sql.indexOf(statement) < (sql.indexOf("-- Contract") + 1 || sql.length), sql);
      assert.equal(existsSync(path("main", "draft.up.sql")), false);
      assert.equal((await run<{ count: number }>(verifyGenerated(path("main"), dialect))).count, 3);
    };
    try {
      await staleDraft(dialect, directory, schemas, { draft: fill });
      await run(await finalize(merged));
      await finalized(fill);

      // The target wrote what the carried statement reads, or writes.
      for (const statement of [fill, "UPDATE a SET name = \x27d\x27;"]) {
        await staleDraft(dialect, directory, schemas, {
          draft: statement,
          pulled: "UPDATE a SET name = \x27p\x27;",
        });
        await fails(
          await finalize(merged),
          /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql writes or reads what .*000002\.up\.sql writes\n.*generate --draft/,
        );
        untouched();
      }

      // The sources drop the column the later migration added: no answer on the draft\x27s line.
      await staleDraft(dialect, directory, schemas, { draft: fill });
      await fails(
        await finalize(schemas.drafted),
        /stale draft: the answers of its decisions line.*\n[^]*\bx\b[^]*Discard the draft and run `generate --draft`/,
      );
      untouched();

      // Without the hook the draft is not regenerated.
      const unhooked: AnyDialect = { ...dialect };
      delete (unhooked as { carryStatements?: unknown }).carryStatements;
      await fails(
        await finalize(merged, unhooked),
        /Regenerate the draft and carry its data statements over by hand/,
      );
      untouched();

      // A `migrate` answer of the draft\x27s decisions line holds over the tip.
      const columns = (...extra: string[]) =>
        `CREATE TABLE a (${["id integer NOT NULL PRIMARY KEY", ...extra].join(", ")});`;
      const migrating = {
        base: columns("old text"),
        drafted: columns("slug text"),
        pulled: columns("old text", "x integer"),
      };
      rmSync(directory, { force: true, recursive: true });
      await run(
        generateMigration(dialect, await run<never>(dialect.parse(migrating.base)), path("main")),
      );
      cpSync(path("main"), path("other"), { recursive: true });
      const lock = JSON.parse(readFileSync(path("main", "uncutsql.lock.json"), "utf8"));
      const questions = await run<{ decisions: object[] }>(
        prepareMigrationDecisions(
          lock.database,
          await model(migrating.drafted),
          dialect.typeChange,
        ),
      );
      await run(
        generateMigration(
          dialect,
          await run<never>(dialect.parse(migrating.drafted)),
          path("main"),
          {
            ...questions,
            decisions: questions.decisions.map((item) => ({
              ...item,
              resolution: { action: "migrate" },
            })),
          },
        ),
      );
      await run(
        generateMigration(
          dialect,
          await run<never>(dialect.parse(migrating.pulled)),
          path("other"),
        ),
      );
      for (const file of ["000002.up.sql", "000002.down.sql", "uncutsql.lock.json"]) {
        cpSync(path("other", file), path("main", file));
      }
      const copy = "UPDATE a SET slug = old;";
      const draft = readFileSync(path("main", "draft.up.sql"), "utf8");
      writeFileSync(
        path("main", "draft.up.sql"),
        draft.replace("-- Fill: write the data step here.", copy),
      );
      // Through the command, which reads the configured schema.
      writeFileSync(path("schema.sql"), columns("x integer", "slug text"));
      writeFileSync(
        path("uncutsql.config.json"),
        JSON.stringify({
          dialect: name === "sqlite" ? sqliteDialect : postgresqlDialect,
          migrations: "main",
          schema: "schema.sql",
        }),
      );
      const result = spawnSync(process.execPath, [cli, "finalize"], {
        cwd: directory,
        encoding: "utf8",
      });
      if (name === "sqlite") {
        // The rebuild copy after the fill is classified authored: it overlaps the regenerated one,
        // as an edited copy does (ADR 0050 encoding i).
        assert.equal(result.status, 1, result.stdout);
        assert.match(
          result.stderr,
          /draft\.up\.sql: stale draft: .*\ncarried statement \d+ of draft\.up\.sql edits the rebuild copy of main\.a, which the regenerated migration rebuilds too\n/,
        );
        assert.equal(existsSync(path("main", "000003.up.sql")), false);
        assert.equal(existsSync(path("main", "draft.up.sql")), true);
      } else {
        assert.equal(result.status, 0, result.stderr);
        await finalized(copy);
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
}
