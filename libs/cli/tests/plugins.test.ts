import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Result } from "effect";

import { loadDialectModule } from "@uncutsql/cli";

import { resolveConfig, UsageError } from "../src/config.ts";
import officialPlugins from "../src/official-plugins.json" with { type: "json" };
import { loadDialect, loadDriver, PluginError, pluginPackage } from "../src/plugins.ts";
import { runCommands } from "../src/router.ts";
import { ConfigurationError } from "../src/shared-config.ts";

const fixture = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-plugins-"));
  const put = (name: string, content: string) => writeFileSync(join(cwd, name), content);
  const effect = JSON.stringify(import.meta.resolve("effect"));
  put(
    "dialect.mjs",
    `import { Effect } from ${effect};
    export default { name: 'fixture', parse: value => Effect.succeed(value),
      format: value => Effect.succeed('fixture:' + value),
      toDatabaseSchema: () => Effect.succeed({tables:[]}),
      lowerMigration: value => Effect.succeed(value), encodeMigration: () => Effect.succeed('') };`,
  );
  put("bad.mjs", "throw new Error('should not be loaded');");
  const run = (args: string[], input = "input") =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8", input },
    );
  return { close: () => rmSync(cwd, { force: true, recursive: true }), cwd, put, run };
};

test("CLI loads configured dialects without loading the configured driver", () => {
  const f = fixture();
  try {
    f.put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: "./dialect.mjs", driver: "./bad.mjs" }),
    );
    const result = f.run(["format"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "fixture:input\n");
    assert.equal(result.stderr, "");
    const apply = f.run(["apply", "target"]);
    assert.equal(apply.status, 1);
    assert.match(apply.stderr, /Cannot load driver.*should not be loaded/);
  } finally {
    f.close();
  }
});

test("CLI check skips down files outside a migration and still checks schemas and stdin", (t) => {
  const f = fixture();
  t.after(f.close);
  const config = (schema: string) =>
    f.put(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: fileURLToPath(new URL("../../sqlite/src/index.ts", import.meta.url)),
        schema,
      }),
    );
  const down = "ALTER TABLE t DROP;\n";
  f.put("undo.down.sql", down);
  f.put("schema.sql", down);
  config("schema.sql");
  const invalid = f.run(["check"]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /schema\.sql:1:/);

  const assertSkipped = (result: ReturnType<typeof f.run>) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Skipped standalone down SQL. Use uncutsql verify to check the migration pair.\n" +
        "Reason: undo.down.sql is neither a numbered migration down nor draft.down.sql\n",
    );
    assert.equal(result.stderr, "");
  };
  assertSkipped(f.run(["check", "undo.down.sql"]));
  config("undo.down.sql");
  assertSkipped(f.run(["check"]));

  const missing = f.run(["check", "missing.down.sql"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing\.down\.sql.*ENOENT/);

  mkdirSync(join(f.cwd, "schema.down.sql"));
  f.put("schema.down.sql/undo.down.sql", down);
  f.put("schema.down.sql/table.uncut.sql", "CREATE TABLE t (c TEXT);");
  const directory = f.run(["check", "schema.down.sql"]);
  assert.equal(directory.status, 0, directory.stderr);
  assert.equal(directory.stdout, "Valid supported SQL syntax.\n");
  f.put("schema.down.sql/table.uncut.sql", down);
  const invalidPart = f.run(["check", "schema.down.sql"]);
  assert.equal(invalidPart.status, 1);
  assert.match(invalidPart.stderr, /table\.uncut\.sql:1:/);

  const stdin = f.run(["check", "-"], down);
  assert.equal(stdin.status, 1);
  assert.match(stdin.stderr, /<stdin>:1:/);
});

test("CLI check reports a statement not supported yet with its file, and no other failure", (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    "uncutsql.config.json",
    JSON.stringify({
      dialect: fileURLToPath(new URL("../../sqlite/src/index.ts", import.meta.url)),
      schema: "schema",
    }),
  );
  mkdirSync(join(f.cwd, "schema"));
  f.put("schema/a.uncut.sql", "CREATE TABLE a (id integer);\nDROP TABLE missing;\n");
  const other = f.run(["check"]);
  assert.equal(other.status, 0, other.stderr);

  f.put(
    "schema/b.uncut.sql",
    "CREATE TABLE b (id integer);\nCREATE TABLE x AS SELECT rowid FROM b;\n",
  );
  const result = f.run(["check"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /schema\/b\.uncut\.sql: statement 2: .*not supported yet/);
  assert.doesNotMatch(result.stderr, /missing/);

  const stdin = f.run(
    ["check", "-"],
    "CREATE TABLE b (id integer);\nCREATE TABLE x AS SELECT rowid FROM b;",
  );
  assert.equal(stdin.status, 1);
  assert.match(stdin.stderr, /<stdin>: statement 2: .*not supported yet/);
});

test("CLI flags override config and explicit config resolves relative module paths from its directory", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.cwd, "config"));
    f.put("config/settings.json", JSON.stringify({ dialect: "../dialect.mjs" }));
    let result = f.run(["format", "--config", "config/settings.json"]);
    assert.equal(result.status, 0, result.stderr);
    f.put("config/settings.json", JSON.stringify({ dialect: "../bad.mjs" }));
    result = f.run(["--config=config/settings.json", "format", "--dialect=./dialect.mjs"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "fixture:input\n");
  } finally {
    f.close();
  }
});

test("package config precedes discovered config; JS config supports default export", () => {
  const f = fixture();
  try {
    f.put("uncutsql.config.mjs", "export default { dialect: './dialect.mjs' };");
    assert.equal(f.run(["format"]).status, 0);
    f.put("package.json", JSON.stringify({ uncutsql: { dialect: "./bad.mjs" } }));
    assert.match(f.run(["format"]).stderr, /should not be loaded/);
    assert.equal(f.run(["format", "--config", "uncutsql.config.mjs"]).status, 0);
  } finally {
    f.close();
  }
});

test("bare plugin packages resolve from the consumer with import export conditions", async () => {
  const f = fixture();
  try {
    const dir = join(f.cwd, "node_modules", "fixture-dialect");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        exports: { import: "./index.mjs" },
        name: "fixture-dialect",
        type: "module",
      }),
    );
    writeFileSync(join(dir, "index.mjs"), readFileSync(join(f.cwd, "dialect.mjs")));
    const result = f.run(["format", "--dialect", "fixture-dialect"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "fixture:input\n");
    const loaded = await Effect.runPromise(
      loadDialect({ directory: f.cwd, specifier: "fixture-dialect" }),
    );
    assert.equal(loaded.name, "fixture");
  } finally {
    f.close();
  }
});

test("configuration and invalid adapter failures are actionable typed errors", async () => {
  const f = fixture();
  try {
    f.put("invalid.mjs", "export default { name: 'incomplete', parse() {} };");
    for (const specifier of ["./missing.mjs", "./invalid.mjs"]) {
      const result = await Effect.runPromise(
        Effect.result(loadDialect({ directory: f.cwd, specifier })),
      );
      assert.ok(Result.isFailure(result));
      assert.ok(result.failure instanceof PluginError);
    }
    f.put(
      "driver.mjs",
      "export const executor = {dialect:'fixture', checkpoint() {}, apply() {}};",
    );
    assert.equal(
      (await Effect.runPromise(loadDriver({ directory: f.cwd, specifier: "./driver.mjs" })))
        .dialect,
      "fixture",
    );
    assert.match(f.run(["format"]).stderr, /Select a dialect/);
    assert.match(
      f.run(["format", "--config", "missing.json"]).stderr,
      /Configuration file not found/,
    );
    f.put("uncutsql.config.json", '{"dialect": 42}');
    assert.match(f.run(["format"]).stderr, /dialect must be a nonempty/);
    assert.equal(f.run(["--help"]).status, 0);
    const result = await Effect.runPromise(Effect.result(resolveConfig({}, f.cwd)));
    assert.ok(Result.isFailure(result));
    for (const args of [
      ["--dialect"],
      ["--driver="],
      ["--merge-decisions="],
      ["--merge-decisions", "--write-decisions"],
      ["generate", "--write-decisions", "--rewrite-decisions"],
      ["--rewrite-decisions", "--merge-decisions"],
      ["--config", "--dialect"],
      ["--dialect", "x", "--dialect", "y"],
    ]) {
      assert.equal(f.run(args).status, 2, args.join(" "));
    }
  } finally {
    f.close();
  }
});

test("an experimental dialect loads only when the project accepts it by name (ADR 0040)", () => {
  const f = fixture();
  try {
    const dialect = readFileSync(join(f.cwd, "dialect.mjs"), "utf8");
    f.put(
      "experimental.mjs",
      dialect.replace("name: 'fixture',", "name: 'poc', experimental: true,"),
    );
    f.put("uncutsql.config.json", JSON.stringify({ dialect: "./experimental.mjs" }));
    let result = f.run(["format"]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Cannot load dialect "\.\/experimental\.mjs": the "poc" dialect is experimental/,
    );
    assert.match(result.stderr, /add "experimentalDialect": "poc" to the configuration/);
    assert.match(result.stderr, /--experimental-dialect poc/);
    assert.match(result.stderr, /#experimental-plugins/);

    result = f.run(["format", "--experimental-dialect", "poc"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "fixture:input\n");

    f.put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: "./experimental.mjs", experimentalDialect: "other" }),
    );
    result = f.run(["format"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /experimentalDialect accepts "other", not "poc"/);
    assert.equal(f.run(["format", "--experimental-dialect", "poc"]).status, 0);

    f.put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: "./experimental.mjs", experimentalDialect: "poc" }),
    );
    assert.equal(f.run(["format"]).status, 0);

    // A stable dialect ignores the acceptance, whatever it names: graduation needs no edit.
    f.put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: "./dialect.mjs", experimentalDialect: "poc" }),
    );
    result = f.run(["format"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  } finally {
    f.close();
  }
});

test("an experimental driver needs a name and its own acceptance, whatever its dialect (ADR 0040)", async () => {
  const f = fixture();
  try {
    const driver = (fields: string) =>
      `export const executor = {dialect:'fixture', ${fields} checkpoint() {}, apply() {}};`;
    // Each variant has its own file: the module cache keeps the first import of a path.
    const load = (file: string, experimental?: string) =>
      Effect.runPromise(
        Effect.result(
          loadDriver({
            directory: f.cwd,
            specifier: `./${file}`,
            ...(experimental === undefined ? {} : { experimental }),
          }),
        ),
      );
    f.put("unnamed.mjs", driver("experimental: true,"));
    let result = await load("unnamed.mjs", "fixture");
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /experimental without a nonempty name/);

    f.put("invalid.mjs", driver("experimental: 'yes', name: 'poc',"));
    result = await load("invalid.mjs", "poc");
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /experimental must be a boolean/);

    f.put("driver.mjs", driver("experimental: true, name: 'poc',"));
    result = await load("driver.mjs");
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, /the "poc" driver is experimental/);
    assert.match(result.failure.message, /"experimentalDriver": "poc"/);
    // Accepting the dialect's name does not accept the driver.
    assert.ok(Result.isFailure(await load("driver.mjs", "fixture")));
    assert.ok(Result.isSuccess(await load("driver.mjs", "poc")));

    // The database commands load only the driver, so they check it too.
    f.put("uncutsql.config.json", JSON.stringify({ dialect: "./bad.mjs", driver: "./driver.mjs" }));
    const apply = f.run(["apply", "target"]);
    assert.equal(apply.status, 1);
    assert.match(
      apply.stderr,
      /Cannot load driver "\.\/driver\.mjs": the "poc" driver is experimental/,
    );
    assert.doesNotMatch(apply.stderr, /should not be loaded/);
  } finally {
    f.close();
  }
});

test("official experimental labels match each package's declared maturity and name", async () => {
  const source = (specifier: string) =>
    new URL(`../../${specifier.replace("@uncutsql/", "")}/src/index.ts`, import.meta.url).href;
  for (const plugin of officialPlugins) {
    const { dialect } = await import(source(plugin.dialect));
    assert.equal(dialect.experimental === true, plugin.experimental !== undefined, plugin.dialect);
    if (plugin.experimental !== undefined) {
      assert.equal(dialect.name, plugin.experimental, plugin.dialect);
    }
    for (const specifier of plugin.drivers) {
      const { executor } = await import(source(specifier));
      assert.equal(executor.experimental === true, plugin.experimental !== undefined, specifier);
      if (plugin.experimental !== undefined) {
        assert.equal(executor.name, plugin.experimental, specifier);
      }
    }
  }
});

test("init asks once for experimental plugins already accepted by flag or config", () => {
  const f = fixture();
  try {
    const args = [
      "init",
      "--dialect",
      "@uncutsql/mysql",
      "--driver",
      "@uncutsql/mysql-driver",
      "--experimental-dialect",
      "mysql",
    ];
    // Only the driver is pending, so the caution names it alone.
    let result = f.run(args, "\n\n\ny\ny\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /@uncutsql\/mysql-driver is experimental/);
    let config = JSON.parse(readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8"));
    assert.equal(config.experimentalDialect, undefined);
    assert.equal(config.experimentalDriver, "mysql");

    // Both accepted now: a rerun asks nothing.
    result = f.run(["init", "--experimental-dialect", "mysql"], "\n\n\ny\n");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /Use it anyway/);

    // Declining cancels and writes nothing.
    rmSync(join(f.cwd, "uncutsql.config.json"));
    result = f.run(["init", "--dialect", "@uncutsql/duckdb"], "\n\n\n\nn\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Initialization cancelled/);
    assert.throws(() => readFileSync(join(f.cwd, "uncutsql.config.json")));
  } finally {
    f.close();
  }
});

test("apply does not load the dialect and verifies the driver's identity against the lock", () => {
  const f = fixture();
  try {
    f.put("uncutsql.config.json", JSON.stringify({ dialect: "./bad.mjs", driver: "./driver.mjs" }));
    f.put(
      "driver.mjs",
      "export const executor = {dialect:'different', checkpoint() {}, apply() { throw Error('must not execute'); }};",
    );
    mkdirSync(join(f.cwd, "migrations"));
    f.put(
      "migrations/uncutsql.lock.json",
      JSON.stringify({
        database: { tables: [] },
        dialect: "fixture",
        formatVersion: 3,
        lastMigrationId: 1,
        lastMigrationSha256: "a".repeat(64),
      }),
    );
    const result = f.run(["apply", "target"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Lock dialect.*does not match/);
    assert.doesNotMatch(result.stderr, /should not be loaded|must not execute/);
  } finally {
    f.close();
  }
});

test("package boundaries keep the CLI independent and the dialect driver-free", () => {
  const cli = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(cli.dependencies["@uncutsql/sqlite"], undefined);
  assert.equal(cli.dependencies["@uncutsql/sqlite-driver"], undefined);
  for (const name of [
    "@uncutsql/postgresql",
    "@uncutsql/postgresql-driver",
    "pg",
    "@uncutsql/mysql",
    "@uncutsql/mysql-driver",
    "mysql2",
    "@uncutsql/mariadb",
    "@uncutsql/mariadb-driver",
    "@uncutsql/duckdb",
    "@uncutsql/duckdb-driver",
    "@duckdb/node-api",
    "@uncutsql/d1",
    "@uncutsql/d1-driver",
    "miniflare",
    "@uncutsql/libsql",
    "@uncutsql/libsql-driver",
    "libsql",
  ]) {
    assert.equal(cli.dependencies[name], undefined);
    assert.equal(cli.devDependencies?.[name], undefined);
  }
  const visit = (path: URL): string[] =>
    readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), path);
      return entry.isDirectory()
        ? visit(child)
        : entry.name.endsWith(".ts")
          ? [readFileSync(child, "utf8")]
          : [];
    });
  for (const source of visit(new URL("../../sqlite/src/", import.meta.url))) {
    assert.doesNotMatch(source, /node:sqlite|@uncutsql\/sqlite-driver/);
  }
  for (const source of visit(new URL("../src/", import.meta.url))) {
    assert.doesNotMatch(source, /node:sqlite|@uncutsql\/sqlite/);
  }
});

test("init confirms before writing and reuses existing project files on rerun", () => {
  const f = fixture();
  try {
    const args = ["init", "--dialect", "./dialect.mjs", "--driver", "./bad.mjs"];
    assert.match(f.run(args, "\ndb/schema/\ndb/migrations\n").stderr, /cancelled/);
    assert.deepEqual(readdirSync(f.cwd).sort(), ["bad.mjs", "dialect.mjs"]);
    const first = f.run(args, "\ndb/schema/\ndb/migrations\ny\n");
    assert.equal(first.status, 0, first.stderr);
    const config = readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8");
    f.put("db/schema/schema.uncut.sql", "original schema");
    f.put("db/migrations/000001.up.sql", "migration history");
    f.put("db/migrations/000001.down.sql", "rollback history");
    const again = f.run(["init"], "\ny\n");
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8"), config);
    assert.equal(f.run(["format"]).stdout, "fixture:original schema\n");
    assert.equal(
      readFileSync(join(f.cwd, "db/migrations/000001.up.sql"), "utf8"),
      "migration history",
    );
    assert.equal(
      readFileSync(join(f.cwd, "db/migrations/000001.down.sql"), "utf8"),
      "rollback history",
    );
  } finally {
    f.close();
  }
});

test("init uses the directory of an existing module config and detects path conflicts", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.cwd, "project"));
    f.put("project/settings.mjs", "export default { migrations: './history' };");
    f.put("project/history", "existing file");
    const args = [
      "init",
      "--config",
      "project/settings.mjs",
      "--dialect",
      "./dialect.mjs",
      "--driver",
      "./bad.mjs",
    ];
    const conflict = f.run(args, "\ny\n");
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /Expected a migrations directory/);
    assert.deepEqual(readdirSync(join(f.cwd, "project")).sort(), ["history", "settings.mjs"]);
    rmSync(join(f.cwd, "project/history"));
    const result = f.run(args, "\ny\n");
    assert.equal(result.status, 0, result.stderr);
    const check = f.run(["check", "--config", "project/settings.mjs"]);
    assert.equal(check.status, 0, check.stderr);
    assert.match(readFileSync(join(f.cwd, "project/settings.mjs"), "utf8"), /schema\.uncut\.sql/);
    assert.deepEqual(readdirSync(join(f.cwd, "project")).sort(), [
      "history",
      "schema.uncut.sql",
      "settings.mjs",
    ]);
  } finally {
    f.close();
  }
});

test("init asks only for missing migrations and honors an explicit flag", () => {
  const f = fixture();
  try {
    for (const migrations of [undefined, "history"]) {
      f.put(
        "uncutsql.config.json",
        JSON.stringify({
          dialect: "./dialect.mjs",
          driver: "./bad.mjs",
          migrations,
          schema: "schema.sql",
        }),
      );
      const target = migrations ?? "db/migrations";
      const result = f.run(["init"], migrations ? "\ny\n" : `\n${target}\ny\n`);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr.includes("Migrations directory [migrations]"), !migrations);
      assert.equal(
        JSON.parse(readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8")).migrations,
        target,
      );
      assert.deepEqual(readdirSync(join(f.cwd, target)), []);
    }
    const flagged = f.run(["init", "--migrations", "from-flag"], "\ny\n");
    assert.equal(flagged.status, 0, flagged.stderr);
    assert.deepEqual(readdirSync(join(f.cwd, "from-flag")), []);
  } finally {
    f.close();
  }
});

test("init offers official plugins by number and accepts custom modules independently", () => {
  for (const [dialectAnswer, driverAnswer, dialect, driver] of [
    ["1", "1", "@uncutsql/sqlite", "@uncutsql/sqlite-driver"],
    ["1", "./custom-driver.mjs", "@uncutsql/sqlite", "./custom-driver.mjs"],
    ["./dialect.mjs", "1", "./dialect.mjs", "@uncutsql/sqlite-driver"],
    ["./dialect.mjs", "2", "./dialect.mjs", "@uncutsql/postgresql-driver"],
    ["2", "1", "@uncutsql/postgresql", "@uncutsql/postgresql-driver"],
    ["3", "1", "@uncutsql/mysql", "@uncutsql/mysql-driver"],
    ["./dialect.mjs", "3", "./dialect.mjs", "@uncutsql/mysql-driver"],
    ["4", "1", "@uncutsql/mariadb", "@uncutsql/mariadb-driver"],
    ["./dialect.mjs", "4", "./dialect.mjs", "@uncutsql/mariadb-driver"],
    ["5", "1", "@uncutsql/duckdb", "@uncutsql/duckdb-driver"],
    ["./dialect.mjs", "5", "./dialect.mjs", "@uncutsql/duckdb-driver"],
    ["6", "1", "@uncutsql/d1", "@uncutsql/d1-driver"],
    ["./dialect.mjs", "6", "./dialect.mjs", "@uncutsql/d1-driver"],
    ["7", "1", "@uncutsql/libsql", "@uncutsql/libsql-driver"],
    ["./dialect.mjs", "7", "./dialect.mjs", "@uncutsql/libsql-driver"],
    ["", "", undefined, undefined],
  ] as const) {
    const f = fixture();
    try {
      const accepted = (specifier: string | undefined) =>
        /^@uncutsql\/(mysql|mariadb|duckdb|d1|libsql)(-driver)?$/.exec(specifier ?? "")?.[1];
      const experimental = [accepted(dialect), accepted(driver)].some(Boolean);
      const answers = [
        "",
        dialectAnswer,
        driverAnswer,
        "",
        "",
        ...(experimental ? ["y"] : []),
        "y",
      ];
      const result = f.run(["init"], [...answers, ""].join("\n"));
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /1\) @uncutsql\/sqlite\n/);
      assert.match(result.stderr, /2\) @uncutsql\/postgresql\n/);
      assert.match(result.stderr, /3\) @uncutsql\/mysql \(experimental\)\n/);
      assert.match(result.stderr, /4\) @uncutsql\/mariadb \(experimental\)\n/);
      assert.match(result.stderr, /5\) @uncutsql\/duckdb \(experimental\)\n/);
      assert.match(result.stderr, /6\) @uncutsql\/d1 \(experimental\)\n/);
      assert.match(result.stderr, /7\) @uncutsql\/libsql \(experimental\)\n/);
      if (dialect === "@uncutsql/postgresql") {
        assert.match(result.stderr, /1\) @uncutsql\/postgresql-driver\n/);
        assert.doesNotMatch(result.stderr, /@uncutsql\/sqlite-driver/);
      } else if (dialect === "@uncutsql/mysql") {
        assert.match(result.stderr, /1\) @uncutsql\/mysql-driver \(experimental\)\n/);
        assert.doesNotMatch(result.stderr, /@uncutsql\/sqlite-driver|postgresql-driver/);
        assert.doesNotMatch(result.stderr, /mariadb-driver/);
      } else if (dialect === "@uncutsql/mariadb") {
        assert.match(result.stderr, /1\) @uncutsql\/mariadb-driver \(experimental\)\n/);
        assert.doesNotMatch(result.stderr, /sqlite-driver|postgresql-driver|mysql-driver/);
      } else if (dialect === "@uncutsql/duckdb") {
        assert.match(result.stderr, /1\) @uncutsql\/duckdb-driver \(experimental\)\n/);
        assert.doesNotMatch(result.stderr, /sqlite-driver|postgresql-driver|mysql-driver/);
        assert.doesNotMatch(result.stderr, /mariadb-driver/);
      } else if (dialect === "@uncutsql/d1") {
        assert.match(result.stderr, /1\) @uncutsql\/d1-driver \(experimental\)\n/);
        assert.doesNotMatch(result.stderr, /sqlite-driver|postgresql-driver|mysql-driver/);
        assert.doesNotMatch(result.stderr, /mariadb-driver|duckdb-driver/);
      } else if (dialect === "@uncutsql/libsql") {
        assert.match(result.stderr, /1\) @uncutsql\/libsql-driver \(experimental\)\n/);
        assert.doesNotMatch(result.stderr, /sqlite-driver|postgresql-driver|mysql-driver/);
        assert.doesNotMatch(result.stderr, /mariadb-driver|duckdb-driver|d1-driver/);
      } else {
        assert.match(result.stderr, /1\) @uncutsql\/sqlite-driver\n/);
      }
      const config = JSON.parse(readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8"));
      assert.equal(config.dialect, dialect);
      assert.equal(config.driver, driver);
      assert.equal(config.experimentalDialect, accepted(dialect));
      assert.equal(config.experimentalDriver, accepted(driver));
      assert.equal(result.stderr.includes("Use it anyway?"), experimental);
    } finally {
      f.close();
    }
  }
});

test("init creates an independent named config from the prompt or flag", () => {
  const f = fixture();
  try {
    f.put("uncutsql.config.json", "invalid default");
    for (const flag of [false, true]) {
      const name = flag ? "alternate/flag.json" : "alternate/prompt.json";
      const args = ["init", "--dialect", "./dialect.mjs", "--driver", "./bad.mjs"];
      if (flag) {
        args.push("--config", name);
      }
      const result = f.run(args, (flag ? "" : name + "\n") + "tables.sql\nhistory\ny\n");
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(name));
      const config = JSON.parse(readFileSync(join(f.cwd, name), "utf8"));
      assert.equal(config.schema, "tables.sql");
      assert.equal(config.migrations, "history");
      const check = f.run(["check", "--config", name]);
      assert.equal(check.status, 0, check.stderr);
    }
    assert.equal(readFileSync(join(f.cwd, "uncutsql.config.json"), "utf8"), "invalid default");
  } finally {
    f.close();
  }
});

test("init saves missing fields in the discovered package config only after confirmation", () => {
  const f = fixture();
  try {
    const manifest = {
      name: "project",
      uncutsql: { decisions: "review.json", dialect: "./dialect.mjs" },
    };
    const original = JSON.stringify(manifest);
    f.put("package.json", original);
    const answers = "\n./bad.mjs\ndb/schema.sql\ndb/history\n";
    const cancelled = f.run(["init"], answers + "n\n");
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.equal(readFileSync(join(f.cwd, "package.json"), "utf8"), original);
    const result = f.run(["init"], answers + "y\n");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(f.cwd, "package.json"), "utf8")), {
      name: "project",
      uncutsql: {
        ...manifest.uncutsql,
        driver: "./bad.mjs",
        migrations: "db/history",
        schema: "db/schema.sql",
      },
    });
    const check = f.run(["check"]);
    assert.equal(check.status, 0, check.stderr);
  } finally {
    f.close();
  }
});

test("init lists available configs and displays all six steps for the selected file", () => {
  const f = fixture();
  try {
    f.put("uncutsql.config.mjs", "throw Error('unselected config loaded')");
    f.put(
      "reporting.json",
      JSON.stringify({ dialect: "./dialect.mjs", driver: "./bad.mjs", schema: "report.sql" }),
    );
    const result = f.run(["init"], "2\nreports/history\ny\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /1\) uncutsql.config.mjs\n  2\) reporting.json/);
    const steps = [...result.stderr.matchAll(/\d+\/6 [^\n]+/g)].map(([line]) => line);
    assert.equal(steps.length, 6);
    assert.equal(steps[0], "1/6 Choose a config file");
    assert.equal(steps[1], "2/6 Use dialect ./dialect.mjs (already set in config)");
    assert.equal(steps[2], "3/6 Use driver ./bad.mjs (already set in config)");
    assert.match(steps[3]!, /^4\/6 Use schema .*report\.sql \(already set in config\)$/);
    assert.match(steps[4]!, /^5\/6 Migrations directory \[migrations\]:/);
    assert.match(steps[5]!, /^6\/6 Initialize project\?/);
    assert.equal(
      JSON.parse(readFileSync(join(f.cwd, "reporting.json"), "utf8")).migrations,
      "reports/history",
    );
  } finally {
    f.close();
  }
});

test("init neither loads the dialect nor checks its managedSchemas rules", () => {
  const f = fixture();
  try {
    // The configured dialect module does not exist: setup works before plugins are installed.
    f.put(
      "reporting.json",
      JSON.stringify({ dialect: "./missing.mjs", managedSchemas: [], schema: "report.sql" }),
    );
    const result = f.run(["init"], "1\n\n\ny\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /2\/6 Use dialect \.\/missing\.mjs \(already set in config\)/);
    assert.ok(!result.stderr.includes("managedSchemas"), result.stderr);
    assert.ok(!result.stderr.includes("Cannot load dialect"), result.stderr);
  } finally {
    f.close();
  }
});

test("registered commands show help before config discovery", () => {
  const f = fixture();
  try {
    f.put("uncutsql.config.mjs", "throw Error('config loaded')");
    for (const command of [
      "init",
      "check",
      "format",
      "verify",
      "generate",
      "diff",
      "decisions",
      "migration",
      "apply",
      "up",
      "down",
      "extract",
      "adopt",
      "compact",
    ]) {
      const result = f.run([command, "--help"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.includes(`uncutsql ${command} [flags]`));
      assert.match(result.stdout, /--migrations/);
      assert.equal(result.stdout.includes("--yes"), command === "compact");
      assert.equal(
        result.stdout.includes("--write-decisions"),
        command === "generate" || command === "migration",
      );
    }
    for (const args of [
      ["init", "extra"],
      ["init", "--schema=-"],
      ["--yes", "init"],
    ]) {
      const result = f.run(args);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /config loaded|Config file\n/);
    }
    const invalid = f.run(["verify", "a", "b"]);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /Unexpected positional argument/);
  } finally {
    f.close();
  }
});

test("review commands reject competing modes before opening config", async () => {
  for (const args of [
    ["migration", "before.sql", "after.sql", "--decisions=a.json", "--merge-decisions"],
    ["generate", "--decisions=a.json", "--merge-decisions"],
    ["generate", "--write-decisions", "--rewrite-decisions"],
    ["generate", "--interactive", "--decisions=a.json"],
  ]) {
    const result = await Effect.runPromise(
      runCommands([...args, "--config=missing.json"]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.result,
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof UsageError);
    assert.match(result.failure.message, /decision-file/);
  }
});

test("adopt and compact reject invalid migration numbers before config discovery", async () => {
  for (const command of [["adopt", "database"], ["compact"]]) {
    for (const number of ["1e2", "1.5", "9007199254740992"]) {
      const result = await Effect.runPromise(
        runCommands([...command, number, "--config=missing.json"]).pipe(
          Effect.provide(NodeServices.layer),
          Effect.result,
        ),
      );
      assert.ok(Result.isFailure(result));
      assert.ok(result.failure instanceof UsageError, result.failure.message);
    }
  }
});

test("loadDialectModule resolves every specifier form and keeps language-only modules usable", async () => {
  const f = fixture();
  try {
    const service = (name: string) =>
      `export const languageService = { name: ${JSON.stringify(name)}, analyze: () => ({ declarations: [], diagnostics: [], references: [], symbols: [] }) };`;
    const dir = join(f.cwd, "node_modules", "fixture-language");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        exports: { import: "./index.mjs" },
        name: "fixture-language",
        type: "module",
      }),
    );
    writeFileSync(join(dir, "index.mjs"), service("bare"));
    f.put("relative.mjs", service("relative"));
    f.put("absolute.mjs", service("absolute"));
    f.put("file-url.mjs", service("file-url"));
    f.put("no-export.mjs", "export default { languageService: { analyze() { return null; } } };");
    f.put("not-record.mjs", "export const languageService = 42;");
    f.put("no-analyze.mjs", "export const languageService = { parse() {} };");
    f.put(
      "dialect-and-service.mjs",
      `${service("both")}\nexport { default as dialect } from "./dialect.mjs";`,
    );
    const load = (specifier: string) =>
      Effect.runPromise(
        Effect.result(loadDialectModule({ config: {}, dialect: { directory: f.cwd, specifier } })),
      );
    const nameOf = async (specifier: string) => {
      const result = await load(specifier);
      assert.ok(Result.isSuccess(result), specifier);
      assert.ok("dialectError" in result.success, specifier);
      assert.ok(result.success.dialectError instanceof PluginError, specifier);
      assert.match(result.success.dialectError.message, /Module must export dialect/);
      return (result.success.languageService as { name?: string } | undefined)?.name;
    };

    assert.equal(await nameOf("fixture-language"), "bare");
    assert.equal(await nameOf("./relative.mjs"), "relative");
    assert.equal(await nameOf(join(f.cwd, "absolute.mjs")), "absolute");
    assert.equal(await nameOf(pathToFileURL(join(f.cwd, "file-url.mjs")).href), "file-url");
    const both = await load("./dialect-and-service.mjs");
    assert.ok(Result.isSuccess(both));
    assert.ok("dialect" in both.success);
    assert.equal(both.success.dialect.name, "fixture");
    assert.equal((both.success.languageService as { name?: string } | undefined)?.name, "both");

    const none = await Effect.runPromise(
      loadDialectModule({
        config: {},
        dialect: { directory: f.cwd, specifier: "./no-export.mjs" },
      }),
    );
    assert.equal(none.languageService, undefined);
    const noService = await Effect.runPromise(
      loadDialectModule({ config: {}, dialect: { directory: f.cwd, specifier: "./dialect.mjs" } }),
    );
    assert.equal(noService.languageService, undefined);
    assert.ok("dialect" in noService);
    assert.equal(noService.dialect.name, "fixture");

    for (const specifier of [
      "./not-record.mjs",
      "./no-analyze.mjs",
      "./missing.mjs",
      "not-installed-language-package",
    ]) {
      const result = await load(specifier);
      assert.ok(Result.isFailure(result), specifier);
      assert.ok(result.failure instanceof PluginError, specifier);
      assert.ok(
        result.failure.message.startsWith(
          `Cannot load language service ${JSON.stringify(specifier)}: `,
        ),
        specifier,
      );
    }
  } finally {
    f.close();
  }
});

test("loadDialectModule preserves the service when dialect settings are refused", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    "experimental.mjs",
    `import base from "./dialect.mjs";
    export const dialect = { ...base, experimental: true };
    export const languageService = { analyze: () => ({}) };`,
  );
  const selection = { directory: f.cwd, specifier: "./experimental.mjs" };
  const rejected = await Effect.runPromise(loadDialectModule({ config: {}, dialect: selection }));
  assert.ok(rejected.languageService);
  assert.ok("dialectError" in rejected);
  assert.ok(rejected.dialectError instanceof PluginError);
  assert.match(rejected.dialectError.message, /the "fixture" dialect is experimental/);

  const accepted = { ...selection, experimental: "fixture" };
  const supported = await Effect.runPromise(loadDialectModule({ config: {}, dialect: accepted }));
  assert.ok("dialect" in supported);
  assert.equal(supported.languageService, rejected.languageService);

  const unsupported = await Effect.runPromise(
    loadDialectModule({ config: { managedSchemas: ["public"] }, dialect: accepted }),
  );
  assert.equal(unsupported.languageService, rejected.languageService);
  assert.ok("dialectError" in unsupported);
  assert.ok(unsupported.dialectError instanceof ConfigurationError);
  assert.equal(
    unsupported.dialectError.message,
    "managedSchemas is not supported by the fixture dialect yet",
  );
});

test("loadDialectModule validates managedSchemas against the loaded dialect's rules", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    "schema-rules.mjs",
    `import base from "./dialect.mjs";
    export const dialect = { ...base,
      managedSchemaRules: { noun: "Schema", predefined: ["public"] } };`,
  );
  f.put(
    "database-rules.mjs",
    `import base from "./dialect.mjs";
    export const dialect = { ...base,
      managedSchemaRules: { noun: "Database", predefined: [] } };`,
  );
  const load = (specifier: string, managedSchemas: readonly string[] | undefined) =>
    Effect.runPromise(
      loadDialectModule({
        config: managedSchemas === undefined ? {} : { managedSchemas },
        dialect: { directory: f.cwd, specifier },
      }),
    );
  /** The refusal message, or undefined when the module loads with its dialect. */
  const refused = async (specifier: string, managedSchemas: readonly string[] | undefined) => {
    const loaded = await load(specifier, managedSchemas);
    if ("dialect" in loaded) {
      return undefined;
    }
    assert.ok(loaded.dialectError instanceof ConfigurationError);
    return loaded.dialectError.message;
  };
  const empty = 'Configuration: managedSchemas cannot be empty: it must include "public"';
  const noPublic =
    'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet';
  const unsupported = "managedSchemas is not supported by the fixture dialect yet";
  // An absent list is not validated, whatever the rules.
  assert.ok("dialect" in (await load("./schema-rules.mjs", undefined)));
  // Schema rules: the PostgreSQL shape is required post-load.
  assert.equal(await refused("./schema-rules.mjs", ["public"]), undefined);
  assert.equal(await refused("./schema-rules.mjs", ["public", "app"]), undefined);
  assert.equal(await refused("./schema-rules.mjs", []), empty);
  assert.equal(await refused("./schema-rules.mjs", ["app"]), noPublic);
  // Names are case-sensitive: "Public" is not the predefined "public".
  assert.equal(await refused("./schema-rules.mjs", ["Public"]), noPublic);
  // Database rules: no predefined names, so [] and any list pass the post-load validation.
  for (const managedSchemas of [[], ["app"], ["Public"]]) {
    assert.equal(await refused("./database-rules.mjs", managedSchemas), undefined);
  }
  // A dialect without support refuses by name, before the rules of any shape.
  assert.equal(await refused("./dialect.mjs", ["public"]), unsupported);
  assert.equal(await refused("./dialect.mjs", []), unsupported);
  assert.equal(await refused("./dialect.mjs", ["app"]), unsupported);
});

test("loadDialectModule keeps the exported languageService on a refused managedSchemas list", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.put(
    "schema-rules.mjs",
    `import base from "./dialect.mjs";
    export const dialect = { ...base,
      managedSchemaRules: { noun: "Schema", predefined: ["public"] } };
    export const languageService = { analyze: () => ({ declarations: [], diagnostics: [], references: [], symbols: [] }) };`,
  );
  const selection = { directory: f.cwd, specifier: "./schema-rules.mjs" };
  const exported = await import(pathToFileURL(join(f.cwd, "schema-rules.mjs")).href);
  const refused = await Effect.runPromise(
    loadDialectModule({ config: { managedSchemas: ["app"] }, dialect: selection }),
  );
  assert.ok(!("dialect" in refused));
  assert.ok("dialectError" in refused);
  assert.ok(refused.dialectError instanceof ConfigurationError);
  assert.equal(refused.languageService, exported.languageService);

  const valid = await Effect.runPromise(
    loadDialectModule({ config: { managedSchemas: ["public"] }, dialect: selection }),
  );
  assert.ok("dialect" in valid);
  assert.equal(valid.languageService, exported.languageService);
});

test("pluginPackage names the package or the relative file of a plugin", async (t) => {
  const f = fixture();
  t.after(f.close);
  const lib = join(f.cwd, "node_modules", "@scope", "dia");
  mkdirSync(join(lib, "dist"), { recursive: true });
  writeFileSync(
    join(lib, "package.json"),
    JSON.stringify({
      exports: { ".": "./dist/index.js", "./sub": "./dist/sub.js" },
      name: "@scope/dia",
      version: "1.2.3",
    }),
  );
  writeFileSync(join(lib, "dist", "index.js"), "export {};");
  writeFileSync(join(lib, "dist", "sub.js"), "export {};");
  const manifest = join(realpathSync(lib), "package.json");
  const resolved = (specifier: string) =>
    Effect.runPromise(pluginPackage({ directory: f.cwd, specifier }));

  const expected = { manifest, name: "@scope/dia", version: "1.2.3" };
  assert.deepEqual(await resolved("@scope/dia"), expected);
  assert.deepEqual(await resolved("@scope/dia/sub"), expected);
  assert.deepEqual(await resolved("./dialect.mjs"), { path: "dialect.mjs" });
  assert.deepEqual(await resolved(pathToFileURL(join(f.cwd, "dialect.mjs")).href), {
    path: "dialect.mjs",
  });
  assert.deepEqual(await resolved(join(f.cwd, "dialect.mjs")), { path: "dialect.mjs" });
  await assert.rejects(resolved("@scope/missing"), (error: Error) =>
    /Cannot resolve "@scope\/missing"/.test(error.message),
  );
});
