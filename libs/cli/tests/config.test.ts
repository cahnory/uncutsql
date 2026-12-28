import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import { defineConfig, resolveConfig } from "../src/api.ts";
import {
  ConfigurationError,
  discoverInitConfigs,
  resolveStructuralConfig,
  validateManagedSchemas,
} from "../src/config.ts";
import { configUpdate } from "../src/init-config.ts";
import { PluginError } from "../src/plugins.ts";

const fixture = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-config-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  return { cwd, put: (name: string, source: string) => writeFileSync(join(cwd, name), source) };
};

test("nested JSON resolves a schema-only codegen config from its own directory", async (t) => {
  const { cwd, put } = fixture(t);
  const directory = join(cwd, "db");
  mkdirSync(directory);
  const config = defineConfig({
    dialect: "./dialect.mjs",
    generators: {
      alpha: { mapper: "app", options: 0, output: "../generated", plugin: "@fixture/generator" },
      beta: { mapper: "app", output: "./generated", plugin: "file:///fixture/generator.mjs" },
    },
    mappers: {
      app: { options: { custom: [false, null] }, plugin: "./mapper.mjs" },
      other: { plugin: "@fixture/mapper" },
    },
    schema: "./schema",
  });
  put("db/settings.json", JSON.stringify(config));
  const settings = await Effect.runPromise(resolveConfig({ config: "db/settings.json" }, cwd));
  assert.deepEqual(settings.config, config);
  assert.equal(settings.schema, join(directory, "schema"));
  assert.deepEqual(settings.dialect, { directory, specifier: "./dialect.mjs" });
  assert.equal(settings.driver, undefined);
  assert.equal(settings.migrations, undefined);
  assert.deepEqual(settings.mappers, {
    app: { options: { custom: [false, null] }, plugin: { directory, specifier: "./mapper.mjs" } },
    other: { plugin: { directory, specifier: "@fixture/mapper" } },
  });
  assert.deepEqual(settings.generators, {
    alpha: {
      mapper: "app",
      options: 0,
      output: join(cwd, "generated"),
      plugin: { directory, specifier: "@fixture/generator" },
    },
    beta: {
      mapper: "app",
      output: join(directory, "generated"),
      plugin: { directory, specifier: "file:///fixture/generator.mjs" },
    },
  });
});

for (const extension of ["mjs", "ts"]) {
  test(`discovered ${extension} configs preserve executable plugin options`, async (t) => {
    const { cwd, put } = fixture(t);
    const source = `
      import { defineConfig } from ${JSON.stringify(import.meta.resolve("../src/api.ts"))};
      const options${extension === "ts" ? ": () => string" : ""} = () => "custom";
      export default defineConfig({
        mappers: { app: { plugin: './mapper.mjs', options } },
        generators: { output: { plugin: './generator.mjs', mapper: 'app', output: './generated', options: null } },
      });`;
    put(`uncutsql.config.${extension}`, source);
    const settings = await Effect.runPromise(resolveConfig({}, cwd));
    const options = settings.mappers.app?.options;
    assert.equal(typeof options, "function");
    assert.equal(options, settings.config.mappers?.app?.options);
    assert.deepEqual(settings.generators.output, {
      mapper: "app",
      options: null,
      output: join(cwd, "generated"),
      plugin: { directory: cwd, specifier: "./generator.mjs" },
    });
  });
}

test("package.json codegen settings retain discovery precedence", async (t) => {
  const { cwd, put } = fixture(t);
  const config = {
    generators: { output: { mapper: "app", output: join(cwd, "out"), plugin: "generator" } },
    mappers: { app: { plugin: "mapper" } },
  };
  put("package.json", JSON.stringify({ uncutsql: config }));
  put("uncutsql.config.json", "invalid");
  put("codegen.json", JSON.stringify(config));
  const settings = await Effect.runPromise(resolveConfig({}, cwd));
  assert.equal(settings.source?.manifest, true);
  assert.deepEqual(settings.config, config);
  assert.deepEqual(settings.mappers.app?.plugin, { directory: cwd, specifier: "mapper" });
  assert.equal(settings.generators.output?.output, join(cwd, "out"));
  assert.deepEqual(await Effect.runPromise(discoverInitConfigs(cwd)), [
    "package.json",
    "uncutsql.config.json",
    "codegen.json",
  ]);
});

test("generator mapper references must name a configured profile", async (t) => {
  const { cwd, put } = fixture(t);
  const generator = { mapper: "toString", output: "out", plugin: "generator" };
  for (const mappers of [undefined, {}]) {
    put("uncutsql.config.json", JSON.stringify({ generators: { sample: generator }, mappers }));
    const result = await Effect.runPromise(Effect.result(resolveConfig({}, cwd)));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof ConfigurationError);
    assert.match(
      result.failure.message,
      /generators\["sample"\]\.mapper references unknown profile "toString"/,
    );
  }
  put(
    "uncutsql.config.json",
    JSON.stringify({
      generators: { ["__proto__"]: generator },
      mappers: { toString: { plugin: "mapper" } },
    }),
  );
  const settings = await Effect.runPromise(resolveConfig({}, cwd));
  assert.ok(Object.hasOwn(settings.generators, "__proto__"));
  assert.equal(settings.generators.__proto__?.mapper, "toString");
});

test("migration-only config keeps schema, flag and plugin resolution", async (t) => {
  const { cwd, put } = fixture(t);
  const directory = join(cwd, "db");
  mkdirSync(directory);
  put(
    "db/settings.json",
    JSON.stringify({ driver: "./driver.mjs", migrations: "history", schema: "schema.sql" }),
  );
  const settings = await Effect.runPromise(
    resolveConfig({ config: "db/settings.json", dialect: "./dialect.mjs", schema: "-" }, cwd),
  );
  assert.deepEqual(settings.mappers, {});
  assert.deepEqual(settings.generators, {});
  assert.deepEqual(settings.driver, { directory, specifier: "./driver.mjs" });
  assert.deepEqual(settings.dialect, { directory: cwd, specifier: "./dialect.mjs" });
  assert.equal(settings.schema, "-");
  assert.equal(settings.migrations, join(directory, "history"));
});

test("JSONC configs allow comments and trailing commas, and init keeps them", async (t) => {
  const { cwd, put } = fixture(t);
  const text = `{
  // The schema lives beside the migrations.
  "schema": "schema.sql", /* for now */
  "dialect": "./dialect.mjs",
}
`;
  for (const name of ["uncutsql.config.jsonc", ".uncutsqlrc.jsonc", "uncutsql.config.json"]) {
    const directory = join(cwd, `project${name}`);
    mkdirSync(directory);
    writeFileSync(join(directory, name), text);
    const selected = await Effect.runPromise(resolveConfig({}, directory));
    assert.equal(selected.source?.path, join(directory, name));
    assert.equal(selected.schema, join(directory, "schema.sql"));
  }
  put("uncutsql.config.jsonc", text);
  assert.deepEqual(await Effect.runPromise(discoverInitConfigs(cwd)), ["uncutsql.config.jsonc"]);

  const source = { manifest: false, path: join(cwd, "uncutsql.config.jsonc"), text };
  assert.equal(
    await Effect.runPromise(configUpdate(source, { migrations: "migrations" })),
    `{
  // The schema lives beside the migrations.
  "schema": "schema.sql", /* for now */
  "dialect": "./dialect.mjs",
  "migrations": "migrations",
}
`,
  );
  assert.equal(
    await Effect.runPromise(configUpdate(source, { schema: "db.sql" })),
    text.replace('"schema.sql"', '"db.sql"'),
  );
  const manifest = `{
\t"name": "app", // the package
\t"private": true
}
`;
  assert.equal(
    await Effect.runPromise(
      configUpdate(
        { manifest: true, path: join(cwd, "package.json"), text: manifest },
        {
          schema: "schema.sql",
        },
      ),
    ),
    `{
\t"name": "app", // the package
\t"private": true,
\t"uncutsql": {
\t\t"schema": "schema.sql"
\t}
}
`,
  );

  put("broken.jsonc", '{ "schema": "schema.sql" "dialect": "x" }');
  const broken = await Effect.runPromise(
    Effect.result(resolveConfig({ config: "broken.jsonc" }, cwd)),
  );
  assert.ok(Result.isFailure(broken));
  assert.match(broken.failure.message, /Configuration: comma expected at line 1, column 26/);
});

test("resolveConfig is validated by default; resolveStructuralConfig stays structural", async (t) => {
  const { cwd, put } = fixture(t);
  // A fake dialect with PostgreSQL's managed-schema rules. Its methods are only checked to be
  // functions while loading; validation reads the record's fields.
  put(
    "dialect.mjs",
    `export const dialect = {
      name: "fixture",
      managedSchemaRules: { noun: "Schema", predefined: ["public"] },
      parse: () => null,
      format: () => null,
      toDatabaseSchema: () => null,
      lowerMigration: () => null,
      encodeMigration: () => null,
    };`,
  );
  const config = (managedSchemas: unknown) =>
    put("uncutsql.config.json", JSON.stringify({ dialect: "./dialect.mjs", managedSchemas }));
  // The default resolveConfig validates a defined list against the loaded dialect's rules; the
  // structural export resolves the same configuration without loading anything.
  for (const [managedSchemas, message] of [
    [[], 'Configuration: managedSchemas cannot be empty: it must include "public"'],
    [
      ["app"],
      'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
    [
      ["Public"],
      'Configuration: managedSchemas must include "public": an unmanaged public schema is not supported yet',
    ],
  ] as const) {
    config(managedSchemas);
    const validated = await Effect.runPromise(Effect.result(resolveConfig({}, cwd)));
    assert.ok(Result.isFailure(validated));
    assert.equal(validated.failure.message, message);
    const structural = await Effect.runPromise(resolveStructuralConfig({}, cwd));
    assert.deepEqual(structural.config.managedSchemas, managedSchemas);
  }
  // Malformed lists and duplicates still fail both resolutions early, at config time.
  for (const [managedSchemas, message] of [
    ["public", "Configuration: managedSchemas must be a list of nonempty schema names"],
    [["public", ""], "Configuration: managedSchemas must be a list of nonempty schema names"],
    [["public", "app", "app"], 'Configuration: managedSchemas lists "app" more than once'],
  ] as const) {
    config(managedSchemas);
    for (const resolve of [resolveConfig, resolveStructuralConfig]) {
      const result = await Effect.runPromise(Effect.result(resolve({}, cwd)));
      assert.ok(Result.isFailure(result));
      assert.equal(result.failure.message, message);
    }
  }
});

test("validateManagedSchemas accepts [] structurally and refuses malformed lists", async () => {
  // [] passes the structural check: whether an explicit list may be empty is the loaded
  // dialect's decision in checkManagedSchemas (plugins.ts), not the structure's.
  for (const value of [[], ["public"], ["public", "app"]]) {
    assert.ok(
      Result.isSuccess(await Effect.runPromise(Effect.result(validateManagedSchemas(value)))),
      JSON.stringify(value),
    );
  }
  for (const value of ["public", [""], ["public", ""], [1], { length: 0 }]) {
    const result = await Effect.runPromise(Effect.result(validateManagedSchemas(value)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
    assert.equal(
      result.failure.message,
      "Configuration: managedSchemas must be a list of nonempty schema names",
    );
  }
});

test("resolveConfig loads no dialect without a list, and fails with PluginError for a defined list without one", async (t) => {
  const { cwd, put } = fixture(t);
  // Absent list: the configured dialect module does not exist, and resolution still succeeds.
  put("uncutsql.config.json", JSON.stringify({ dialect: "./missing.mjs" }));
  const lazy = await Effect.runPromise(resolveConfig({}, cwd));
  assert.equal(lazy.configured, true);
  // Defined list, no selected dialect: the loader's PluginError, not a ConfigurationError.
  put("uncutsql.config.json", JSON.stringify({ managedSchemas: ["public"] }));
  const refused = await Effect.runPromise(Effect.result(resolveConfig({}, cwd)));
  assert.ok(Result.isFailure(refused));
  assert.ok(refused.failure instanceof PluginError);
  assert.equal(
    refused.failure.message,
    "Cannot load dialect: Select a dialect with --dialect or configuration",
  );
  // The structural export resolves the same configuration without loading anything.
  const structural = await Effect.runPromise(resolveStructuralConfig({}, cwd));
  assert.deepEqual(structural.config.managedSchemas, ["public"]);
  // Defined list with a missing dialect module: the loader's PluginError names the module.
  put(
    "uncutsql.config.json",
    JSON.stringify({ dialect: "./missing.mjs", managedSchemas: ["public"] }),
  );
  const missing = await Effect.runPromise(Effect.result(resolveConfig({}, cwd)));
  assert.ok(Result.isFailure(missing));
  assert.ok(missing.failure instanceof PluginError);
  assert.match(missing.failure.message, /Cannot load dialect/);
});

test("ConfigurationError and validateManagedSchemas are one binding across shared-config, config, plugins and api, in either import order", async () => {
  // Forward order in this process (config.ts and api.ts are already statically imported above).
  const shared = await import("../src/shared-config.ts");
  const config = await import("../src/config.ts");
  const plugins = await import("../src/plugins.ts");
  const api = await import("../src/api.ts");
  assert.equal(config.ConfigurationError, shared.ConfigurationError);
  assert.equal(config.validateManagedSchemas, shared.validateManagedSchemas);
  assert.equal(config.configValidationCapability, 1);
  assert.equal(api.configValidationCapability, 1);
  assert.equal(typeof api.resolveStructuralConfig, "function");
  assert.equal(typeof plugins.loadDialectModule, "function");
  // instanceof and exact messages through the re-exported binding.
  const error = new config.ConfigurationError({ message: "Configuration: boom" });
  assert.ok(error instanceof shared.ConfigurationError);
  assert.equal(error.message, "Configuration: boom");
  const result = await Effect.runPromise(
    Effect.result(shared.validateManagedSchemas(["public", "app", "app"])),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof config.ConfigurationError);
  assert.equal(result.failure.message, 'Configuration: managedSchemas lists "app" more than once');
  // Reverse order in a fresh process: plugins.ts first, then config.ts, shared-config.ts, api.ts.
  const href = (name: string) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const plugins = await import(${href("plugins.ts")});
       const config = await import(${href("config.ts")});
       const shared = await import(${href("shared-config.ts")});
       const api = await import(${href("api.ts")});
       const { Effect, Result } = await import("effect");
       if (config.ConfigurationError !== shared.ConfigurationError) throw new Error("ConfigurationError identity");
       if (config.validateManagedSchemas !== shared.validateManagedSchemas) throw new Error("validateManagedSchemas identity");
       if (api.configValidationCapability !== 1 || config.configValidationCapability !== 1) throw new Error("capability marker");
       if (typeof api.resolveStructuralConfig !== "function") throw new Error("structural export");
       const failure = await Effect.runPromise(
         Effect.result(plugins.checkManagedSchemas({ name: "fixture", managedSchemaRules: { noun: "Schema", predefined: ["public"] } }, [])),
       );
       if (!Result.isFailure(failure)) throw new Error("expected a refusal");
       if (!(failure.failure instanceof shared.ConfigurationError)) throw new Error("instanceof");
       if (failure.failure.message !== 'Configuration: managedSchemas cannot be empty: it must include "public"') {
         throw new Error("message: " + failure.failure.message);
       }
       console.log("ok");`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), "ok");
});
