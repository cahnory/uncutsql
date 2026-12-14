import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import { defineConfig, resolveConfig } from "../src/api.ts";
import { ConfigurationError, discoverInitConfigs } from "../src/config.ts";
import { configUpdate } from "../src/init-config.ts";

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
