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

// The schema source lists the namespaces that the model creates, besides `public`.
const fixture = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-managed-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (file: string, content: string) => writeFileSync(join(cwd, file), content);
  const dialect = (name: string, supported: boolean) => `
    import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    const namespace = name => ({ identity: { name }, name, options: {} });
    export const dialect = {
      name: ${JSON.stringify(name)},
      ${supported ? "supportsManagedSchemas: true," : ""}
      emptyDatabaseSchema: { namespaces: [namespace("public")], tables: [] },
      combineSchemas: parts => parts.at(-1),
      parse: source => {
        const found = /^-- schema (.*)$/m.exec(source);
        return Effect.succeed(found ? JSON.parse(found[1]) : source.split(" ").filter(Boolean));
      },
      format: () => Effect.succeed(""),
      toDatabaseSchema: names => Effect.succeed({
        namespaces: ["public", ...names].map(namespace), tables: [] }),
      lowerMigration: (logical, _before, after) => Effect.succeed({ ...logical, after }),
      encodeMigration: plan => Effect.succeed("CREATE SCHEMA app;\\n-- schema " +
        JSON.stringify(plan.after.namespaces.map(item => item.name).filter(name => name !== "public")) + "\\n"),
      resolveSemanticSchema: () => Effect.succeed({ schema: { relations: [] }, diagnostics: [] })
    };`;
  put("dialect.mjs", dialect("postgresql", true));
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
  const configure = (managedSchemas?: readonly string[]) =>
    put(
      "uncutsql.config.json",
      JSON.stringify({
        dialect: "./dialect.mjs",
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

for (const name of ["sqlite", "d1", "libsql", "mysql", "mariadb", "duckdb"]) {
  test(`the ${name} dialect refuses managedSchemas`, async (t) => {
    const f = fixture(t);
    f.put("dialect.mjs", f.dialect(name, false));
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

test("an invalid managedSchemas list is a ConfigurationError", async (t) => {
  const f = fixture(t);
  for (const [managedSchemas, message] of [
    [
      ["app"],
      'managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
    [[], "managedSchemas must be a nonempty list of nonempty schema names"],
    [["public", ""], "managedSchemas must be a nonempty list of nonempty schema names"],
    [["public", "app", "app"], 'managedSchemas lists "app" more than once'],
  ] as const) {
    f.configure(managedSchemas);
    const result = await Effect.runPromise(Effect.result(resolveConfig({}, f.cwd)));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure.message, `Configuration: ${message}`);
  }
});
