import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import { generateCode } from "../src/api.ts";
import { resolveConfig } from "../src/config.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

// The schema source lists the namespaces that the model creates, besides `public` when the
// dialect has a predefined one.
const fixture = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-managed-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (file: string, content: string) => writeFileSync(join(cwd, file), content);
  const dialect = (
    name: string,
    options: {
      readonly rules?: string;
      readonly supported?: boolean;
      readonly withPublic?: boolean;
    } = {},
  ) => {
    const { rules, supported = false, withPublic = true } = options;
    return `
    import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    const namespace = name => ({ identity: { name }, name, options: {} });
    export const dialect = {
      name: ${JSON.stringify(name)},
      ${supported ? "supportsManagedSchemas: true," : ""}
      ${rules === undefined ? "" : `managedSchemaRules: ${rules},`}
      emptyDatabaseSchema: { namespaces: ${withPublic ? '[namespace("public")]' : "[]"}, tables: [] },
      combineSchemas: parts => parts.at(-1),
      parse: source => {
        const found = /^-- schema (.*)$/m.exec(source);
        return Effect.succeed(found ? JSON.parse(found[1]) : source.split(" ").filter(Boolean));
      },
      format: () => Effect.succeed(""),
      toDatabaseSchema: names => Effect.succeed({
        namespaces: ${withPublic ? '["public", ...names]' : "names"}.map(namespace), tables: [] }),
      lowerMigration: (logical, _before, after) => Effect.succeed({ ...logical, after }),
      encodeMigration: plan => Effect.succeed("CREATE SCHEMA app;\\n-- schema " +
        JSON.stringify(plan.after.namespaces.map(item => item.name).filter(name => name !== "public")) + "\\n"),
      resolveSemanticSchema: () => Effect.succeed({ schema: { relations: [] }, diagnostics: [] })
    };`;
  };
  put("dialect.mjs", dialect("postgresql", { supported: true }));
  put(
    "mapper.mjs",
    `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    export const mapper = {
      descriptor: { name: "fixture-mapper", output: { id: "fixture/application", version: 1 } },
      decodeInput: input => Effect.succeed(input),
      decodeOptions: options => Effect.succeed(options),
      map: () => Effect.succeed({ diagnostics: [], schema: {} })
    };`,
  );
  put(
    "generator.mjs",
    `import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    export default {
      descriptor: { name: "fixture-generator", input: { id: "fixture/application", versions: [1] } },
      decodeInput: input => Effect.succeed(input),
      decodeOptions: options => Effect.succeed(options),
      generate: () => Effect.succeed({ artifacts: [], diagnostics: [] })
    };`,
  );
  put("schema.sql", "app");
  // `unknown` on purpose: some tests configure a structurally invalid list.
  const configure = (managedSchemas?: unknown, experimentalDialect?: string) =>
    put(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: "./dialect.mjs",
        ...(experimentalDialect === undefined ? {} : { experimentalDialect }),
        generators: { out: { mapper: "app", output: "./out", plugin: "./generator.mjs" } },
        managedSchemas,
        mappers: { app: { plugin: "./mapper.mjs" } },
        schema: "./schema.sql",
      }),
    );
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  const codegen = () => Effect.runPromise(Effect.result(generateCode({}, cwd)));
  return { codegen, configure, cwd, dialect, invoke, put };
};

const unmanaged =
  "Schema app is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external";
const notCreated = "Schema auth is in managedSchemas but no schema file creates it";

for (const [managedSchemas, message] of [
  [["public"], unmanaged],
  [["public", "app", "auth"], notCreated],
] as const) {
  test(`generate, diff and codegen report ${message}`, async (t) => {
    const f = fixture(t);
    f.configure(managedSchemas);
    for (const args of [["generate"], ["generate", "--write-decisions"], ["diff"]]) {
      const run = f.invoke(...args);
      assert.equal(run.status, 1, args.join(" "));
      assert.ok(run.stderr.includes(message), run.stderr);
    }
    assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
    assert.ok(!existsSync(join(f.cwd, "uncutsql.decisions.json")));
    const result = await f.codegen();
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "CodegenError");
    assert.ok(result.failure.message.includes(message), result.failure.message);
  });
}

for (const managedSchemas of [undefined, ["public", "app"]]) {
  test(`generate and codegen succeed with managedSchemas ${JSON.stringify(managedSchemas)}`, async (t) => {
    const f = fixture(t);
    f.configure(managedSchemas);
    const run = f.invoke("generate");
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
    assert.ok(Result.isSuccess(await f.codegen()));
  });
}

for (const name of ["sqlite", "d1", "libsql", "mariadb", "duckdb"]) {
  test(`the ${name} dialect refuses managedSchemas`, async (t) => {
    const f = fixture(t);
    f.put("dialect.mjs", f.dialect(name));
    f.configure(["public", "app"]);
    const message = `managedSchemas is not supported by the ${name} dialect yet`;
    const result = await f.codegen();
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "ConfigurationError");
    assert.equal(result.failure.message, message);
    for (const command of ["generate", "diff", "check"]) {
      const run = f.invoke(command);
      assert.equal(run.status, 1, command);
      assert.ok(run.stderr.includes(message), run.stderr);
    }
  });
}

// The support refusal runs after the structure but before the dialect-required shape: [] and
// ["app"] would fail the default shape (nonempty, including "public"), yet the refusal names the
// dialect instead.
for (const name of ["sqlite", "mariadb"]) {
  for (const managedSchemas of [[], ["app"]] as const) {
    test(`the ${name} dialect refuses managedSchemas ${JSON.stringify(managedSchemas)} by name, before the shape`, (t) => {
      const f = fixture(t);
      f.put("dialect.mjs", f.dialect(name));
      f.configure(managedSchemas);
      const run = f.invoke("generate");
      assert.equal(run.status, 1);
      assert.ok(
        run.stderr.includes(`managedSchemas is not supported by the ${name} dialect yet`),
        run.stderr,
      );
      assert.ok(!run.stderr.includes("nonempty list"), run.stderr);
      assert.ok(!run.stderr.includes("must include"), run.stderr);
    });
  }
}

test("a structurally invalid managedSchemas list still fails at config time", async (t) => {
  const f = fixture(t);
  for (const [managedSchemas, message] of [
    ["public", "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
    [
      ["public", ""],
      "Configuration: managedSchemas must be a nonempty list of nonempty schema names",
    ],
    [["public", "app", "app"], 'Configuration: managedSchemas lists "app" more than once'],
  ] as const) {
    f.configure(managedSchemas);
    const result = await Effect.runPromise(Effect.result(resolveConfig({}, f.cwd)));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.message, message);
  }
});

// The dialect-required shape is validated by the default resolveConfig, which loads the selected
// dialect when the list is defined: the list is structurally valid, and the PostgreSQL rules
// refuse it during resolution and in every command, with the messages the structural check gave
// when it ran at config time.
for (const [managedSchemas, message] of [
  [[], "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
  [
    ["app"],
    'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
  ],
] as const) {
  test(`the validated default resolveConfig and the commands refuse managedSchemas ${JSON.stringify(managedSchemas)}`, async (t) => {
    const f = fixture(t);
    f.configure(managedSchemas);
    const resolved = await Effect.runPromise(Effect.result(resolveConfig({}, f.cwd)));
    assert.ok(Result.isFailure(resolved));
    assert.equal(resolved.failure.message, message);
    for (const args of [["generate"], ["diff"]]) {
      const run = f.invoke(...args);
      assert.equal(run.status, 1, args.join(" "));
      assert.ok(run.stderr.includes(message), run.stderr);
    }
    assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
    const result = await f.codegen();
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "ConfigurationError");
    assert.ok(result.failure.message.includes(message), result.failure.message);
  });
}

// A fake MySQL-style dialect pins the rules-driven behavior independently of the real record:
// the connection database is always managed and has no static name, so no name is predefined and
// the noun is Database. The real MySQL record is exercised separately below.
const mysqlRules = '{ noun: "Database", predefined: [] }';
const databaseUnmanaged =
  "Database app is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external";
const databaseNotCreated = "Database app is in managedSchemas but no schema file creates it";
const mysqlDialect = (f: ReturnType<typeof fixture>) =>
  f.put(
    "dialect.mjs",
    f.dialect("mysql", { rules: mysqlRules, supported: true, withPublic: false }),
  );

test("a MySQL-rules dialect manages the connection database and the created databases by default", async (t) => {
  const f = fixture(t);
  mysqlDialect(f);
  f.configure(undefined);
  const run = f.invoke("generate");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  assert.ok(Result.isSuccess(await f.codegen()));
});

test("a MySQL-rules dialect treats [] as the connection database only", async (t) => {
  const f = fixture(t);
  mysqlDialect(f);
  f.configure([]);
  // [] passes the post-load shape validation (no predefined names): the failure is the scope
  // diagnostic, not the nonempty-list configuration error.
  for (const args of [["generate"], ["diff"]]) {
    const run = f.invoke(...args);
    assert.equal(run.status, 1, args.join(" "));
    assert.ok(run.stderr.includes(databaseUnmanaged), run.stderr);
    assert.ok(!run.stderr.includes("nonempty list"), run.stderr);
  }
  assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  const result = await f.codegen();
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure._tag, "CodegenError");
  assert.ok(result.failure.message.includes(databaseUnmanaged), result.failure.message);
});

test("a MySQL-rules dialect manages a listed database the schema files create", async (t) => {
  const f = fixture(t);
  mysqlDialect(f);
  f.configure(["app"]);
  const run = f.invoke("generate");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  assert.ok(Result.isSuccess(await f.codegen()));
});

test("a MySQL-rules dialect requires a listed database to be created", async (t) => {
  const f = fixture(t);
  mysqlDialect(f);
  f.put("schema.sql", "");
  f.configure(["app"]);
  const run = f.invoke("generate");
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(databaseNotCreated), run.stderr);
  assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
});

const realMysql = (f: ReturnType<typeof fixture>) =>
  f.put(
    "dialect.mjs",
    `export { dialect } from ${JSON.stringify(new URL("../../mysql/src/index.ts", import.meta.url).href)};`,
  );
const createdMysqlSchema = "CREATE DATABASE app; CREATE TABLE app.t (id INT PRIMARY KEY);";

test("the real MySQL dialect manages the connection and created databases by default", async (t) => {
  const f = fixture(t);
  realMysql(f);
  f.put("schema.sql", createdMysqlSchema);
  f.configure(undefined, "mysql");
  const check = f.invoke("check");
  assert.equal(check.status, 0, check.stderr);
  const run = f.invoke("generate");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  assert.ok(Result.isSuccess(await f.codegen()));
});

test("the real MySQL dialect treats [] as the unlisted connection database only", async (t) => {
  const f = fixture(t);
  realMysql(f);
  f.put("schema.sql", "CREATE TABLE t (id INT PRIMARY KEY);");
  f.configure([], "mysql");
  const run = f.invoke("generate");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  assert.ok(Result.isSuccess(await f.codegen()));
});

test("the real MySQL dialect refuses a created database outside an explicit empty list", async (t) => {
  const f = fixture(t);
  realMysql(f);
  f.put("schema.sql", createdMysqlSchema);
  f.configure([], "mysql");
  const run = f.invoke("generate");
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(databaseUnmanaged), run.stderr);
  assert.ok(!run.stderr.includes("nonempty list"), run.stderr);
  assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  const result = await f.codegen();
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure.message.includes(databaseUnmanaged), result.failure.message);
});

test("the real MySQL dialect manages a listed database the schema files create", async (t) => {
  const f = fixture(t);
  realMysql(f);
  f.put("schema.sql", createdMysqlSchema);
  f.configure(["app"], "mysql");
  const run = f.invoke("generate");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(join(f.cwd, "migrations", "000001.up.sql")));
  assert.ok(Result.isSuccess(await f.codegen()));
});

test("the real MySQL dialect requires a listed database to be created", async (t) => {
  const f = fixture(t);
  realMysql(f);
  f.put("schema.sql", "");
  f.configure(["app"], "mysql");
  const run = f.invoke("generate");
  assert.equal(run.status, 1);
  assert.ok(run.stderr.includes(databaseNotCreated), run.stderr);
  assert.ok(!existsSync(join(f.cwd, "migrations", "000001.up.sql")));
});

// Every command resolves the configuration through the validated default resolveConfig, so a
// defined managedSchemas list is validated before the command's own early returns. Each case
// below reaches an early return that bypasses the dialect load: without the validation at
// resolution time, the command would print its own early message (or succeed) instead of the
// configuration error.
test("commands validate a defined managedSchemas list before their own early returns", (t) => {
  const f = fixture(t);
  f.put("notes.down.sql", "SELECT 1;");
  const bare = (list: unknown) =>
    f.put(
      "uncutsql.config.json",
      JSON.stringify({ dialect: "./dialect.mjs", managedSchemas: list }),
    );
  const cases: readonly {
    readonly args: readonly string[];
    readonly configure: (list: unknown) => void;
    readonly early: string;
  }[] = [
    // migrationDirectory users that never load a dialect themselves.
    { args: ["discard"], configure: (list) => f.configure(list), early: "No draft." },
    { args: ["compact", "1"], configure: (list) => f.configure(list), early: "Cannot load driver" },
    // generateConfiguredCode returns before loading the dialect.
    {
      args: ["codegen", "nope"],
      configure: (list) => f.configure(list),
      early: "Unknown generator",
    },
    { args: ["codegen"], configure: bare, early: "Configure at least one generator" },
    // Usage errors returned after resolving the configuration but before loading the dialect.
    { args: ["diff"], configure: bare, early: "diff requires a schema path" },
    { args: ["generate"], configure: bare, early: "generate requires a schema path" },
    { args: ["rebase", "--onto", "onto"], configure: bare, early: "rebase requires" },
    // checkDown returns its skip reason before loading the dialect.
    {
      args: ["check", "notes.down.sql"],
      configure: (list) => f.configure(list),
      early: "Skipped standalone down SQL",
    },
  ];
  for (const [managedSchemas, message] of [
    [[], "Configuration: managedSchemas must be a nonempty list of nonempty schema names"],
    [
      ["app"],
      'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
  ] as const) {
    for (const { args, configure, early } of cases) {
      configure(managedSchemas);
      const run = f.invoke(...args);
      const label = `${args.join(" ")} with managedSchemas ${JSON.stringify(managedSchemas)}`;
      assert.equal(run.status, 1, label);
      assert.ok(run.stderr.includes(message), `${label}: ${run.stderr}`);
      assert.ok(!run.stderr.includes(early), `${label}: ${run.stderr}`);
    }
  }
});
