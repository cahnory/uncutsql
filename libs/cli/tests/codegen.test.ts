import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect, Result } from "effect";

import { generateCode } from "../src/api.ts";
import type { CodegenOptions, UncutConfig } from "../src/api.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const fixture = async (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-codegen-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const project = join(cwd, "project");
  mkdirSync(project);
  const put = (file: string, content: string) => writeFileSync(join(project, file), content);
  const moduleUrl = (file: string) => pathToFileURL(join(project, file)).href;
  put(
    "shared.mjs",
    `export { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    export { CodegenError } from ${JSON.stringify(import.meta.resolve("@uncutsql/core"))};
    export const calls = [];
    export const inputs = [];
    export const contract = { id: "fixture/application", version: 1 };
    export const warning = (code, message = code) => ({ code, message, severity: "warning",
      subjects: [{ kind: "relation", identity: { catalog: "fixture_catalog", name: "fixture_table" } }] });`,
  );
  put(
    "dialect.mjs",
    `import { Effect, calls, warning } from "./shared.mjs";
    export const dialect = {
      name: "fixture-dialect",
      parse: source => Effect.sync(() => { calls.push("parse:" + source); return source; }),
      combineSchemas(parts) { calls.push("combine"); return parts.join(","); },
      toDatabaseSchema: (source, side) => Effect.sync(() => {
        calls.push("convert:" + side);
        return { tables: [{ columns: [], constraints: [], identity: { name: source }, name: source, options: {} }] };
      }),
      resolveSemanticSchema: ({ tables: [table] }) => Effect.sync(() => {
        calls.push("resolve");
        const relation = { name: table.name, identity: table.identity, kind: "table",
          status: "resolved", columns: [], keys: [], foreignKeys: [] };
        return { schema: { relations: [relation] }, diagnostics: [warning("resolved")] };
      }),
      encodeMigration() { throw Error("unexpected migration encoding"); },
      format() { throw Error("unexpected formatting"); },
      lowerMigration() { throw Error("unexpected migration planning"); }
    };`,
  );
  put(
    "mapper.mjs",
    `import { Effect, calls, contract, warning } from "./shared.mjs";
    export const mapper = {
      descriptor: { name: "fixture-mapper", output: contract },
      decodeInput: input => Effect.succeed(input),
      decodeOptions: options => {
        calls.push("mapper-options:" + options);
        return typeof options === "string" ? Effect.succeed(options) : Effect.fail(Error("expected a profile label"));
      },
      map: ({ relations: [relation] }, label) => Effect.sync(() => {
        calls.push("map:" + label);
        return { diagnostics: [warning("mapped")], schema: { text: label + ":" + relation.name } };
      })
    };`,
  );
  put(
    "generator.mjs",
    `import { Effect, CodegenError, calls, inputs, contract, warning } from "./shared.mjs";
    export default {
      descriptor: { name: "fixture-generator", input: { id: contract.id, versions: [1] } },
      decodeInput: (input, { version }) => typeof input.text === "string" && version === 1
        ? Effect.succeed(input) : Effect.fail(Error("invalid mapped schema")),
      decodeOptions: options => {
        calls.push("generator-options:" + options);
        return typeof options === "string" ? Effect.succeed(options) : Effect.fail(Error("expected a filename"));
      },
      generate: (input, file) => {
        calls.push("generate:" + file);
        inputs.push(input);
        if (file === "fail") return Effect.fail(new CodegenError({
          code: "fixture-failed", message: "fixture rendering failed", path: "file",
          diagnostics: [{ ...warning("rendering-warning"), subjects: [{
            kind: "column", identity: {
              table: { catalog: "fixture_catalog", schema: "fixture_schema", name: "fixture_table" },
              key: "fixture_column"
            }
          }] }]
        }));
        if (file === "diagnostic") return Effect.succeed({
          artifacts: [], diagnostics: [{ ...warning("fixture-fatal"), severity: "error" }]
        });
        return Effect.succeed({
          diagnostics: [warning(file, input.text)], artifacts: [{ content: input.text, path: file }]
        });
      }
    };`,
  );
  put("must-not-load.mjs", 'throw Error("unexpected module load");');
  put("desired.sql", "single");
  const settings = {
    dialect: "./dialect.mjs",
    generators: {
      first: {
        mapper: "primary",
        options: "first.txt",
        output: "./out/first",
        plugin: "./generator.mjs",
      },
      second: {
        mapper: "primary",
        options: "second.txt",
        output: "./out/second",
        plugin: moduleUrl("generator.mjs"),
      },
      third: {
        mapper: "secondary",
        options: "third.txt",
        output: "./out/third",
        plugin: "./generator.mjs",
      },
    },
    mappers: {
      primary: { options: "primary", plugin: "./mapper.mjs" },
      secondary: { options: "secondary", plugin: "./mapper.mjs" },
    },
    schema: "./desired.sql",
  } satisfies UncutConfig;
  const configure = (overrides: Partial<UncutConfig> = {}) =>
    put("settings.json", JSON.stringify({ ...settings, ...overrides }));
  configure();
  const { calls, inputs }: { calls: string[]; inputs: unknown[] } = await import(
    moduleUrl("shared.mjs")
  );
  const run = (options?: CodegenOptions, stdin = Readable.from(["stdin"])) =>
    generateCode({ config: "./project/settings.json", ...options }, cwd, stdin);
  const invoke = (args: string[], input = "") =>
    spawnSync(process.execPath, [cli, "--config", "./project/settings.json", ...args], {
      cwd,
      encoding: "utf8",
      input,
    });
  return { calls, configure, inputs, invoke, project, put, run, settings };
};

test("codegen returns all artifacts and warnings with one semantic resolution and one mapping per named profile", async (t) => {
  const f = await fixture(t);
  const { diagnostics, outputs } = await Effect.runPromise(f.run());
  assert.deepEqual(f.calls, [
    "parse:single",
    "convert:after",
    "resolve",
    "mapper-options:primary",
    "map:primary",
    "generator-options:first.txt",
    "generate:first.txt",
    "generator-options:second.txt",
    "generate:second.txt",
    "mapper-options:secondary",
    "map:secondary",
    "generator-options:third.txt",
    "generate:third.txt",
  ]);
  assert.equal(f.inputs[0], f.inputs[1]);
  assert.notEqual(f.inputs[0], f.inputs[2]);
  assert.deepEqual(
    outputs,
    ["first", "second", "third"].map((generator) => ({
      artifacts: [
        {
          content: (generator === "third" ? "secondary" : "primary") + ":single",
          path: generator + ".txt",
        },
      ],
      generator,
      output: join(f.project, "out", generator),
    })),
  );
  assert.deepEqual(
    diagnostics.map(({ code, name, stage }) => [code, name, stage]),
    [
      ["resolved", "fixture-dialect", "dialect"],
      ["mapped", "primary", "mapper"],
      ["first.txt", "first", "generator"],
      ["second.txt", "second", "generator"],
      ["mapped", "secondary", "mapper"],
      ["third.txt", "third", "generator"],
    ],
  );
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.severity, "warning");
    assert.deepEqual(diagnostic.subjects, [
      { identity: { catalog: "fixture_catalog", name: "fixture_table" }, kind: "relation" },
    ]);
  }
  assert.ok(!readdirSync(f.project).includes("out"));
});

test("codegen selects only one generator, reads stdin, and skips configured driver and lock", async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.project, "migrations"));
  f.put("migrations/uncutsql.lock.json", "invalid lock");
  f.configure({
    driver: "./must-not-load.mjs",
    generators: {
      first: f.settings.generators.first,
      third: { ...f.settings.generators.third, plugin: "./must-not-load.mjs" },
    },
    mappers: {
      primary: f.settings.mappers.primary,
      secondary: { plugin: "./must-not-load.mjs" },
    },
    migrations: "./migrations",
  });
  const result = await Effect.runPromise(
    f.run({ generator: "first", schema: "-" }, Readable.from(["std", "in"])),
  );
  assert.deepEqual(
    result.outputs.map(({ generator }) => generator),
    ["first"],
  );
  assert.equal(result.outputs[0]?.artifacts[0]?.content, "primary:stdin");
  assert.deepEqual(f.calls, [
    "parse:stdin",
    "convert:after",
    "resolve",
    "mapper-options:primary",
    "map:primary",
    "generator-options:first.txt",
    "generate:first.txt",
  ]);
});

test("codegen combines desired schema parts in discovery order before conversion", async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.project, "parts/sub"), { recursive: true });
  f.put("parts/sub/z.uncut.sql", "nested");
  f.put("parts/a.uncut.sql", "top");
  f.put("parts/ignored.sql", "ignored");
  f.configure({ schema: "./parts" });
  const result = await Effect.runPromise(f.run({ generator: "third" }));
  assert.equal(result.outputs[0]?.artifacts[0]?.content, "secondary:top,nested");
  assert.deepEqual(f.calls.slice(0, 5), [
    "parse:top",
    "parse:nested",
    "combine",
    "convert:after",
    "resolve",
  ]);
});

test("codegen rejects invalid selections, missing profiles and missing resolver capability", async (t) => {
  const f = await fixture(t);
  const failure = async (options?: CodegenOptions) => {
    const result = await Effect.runPromise(Effect.result(f.run(options)));
    assert.ok(Result.isFailure(result));
    return result.failure;
  };
  assert.match((await failure({ generator: "unknown" })).message, /Unknown generator "unknown"/);
  f.configure({ generators: {} });
  assert.match((await failure()).message, /Configure at least one generator/);
  f.configure({ mappers: {} });
  assert.match(
    (await failure()).message,
    /generators\["first"\].mapper references unknown profile "primary"/,
  );
  f.put(
    "no-resolver.mjs",
    `import { dialect } from "./dialect.mjs";
    export default { ...dialect, resolveSemanticSchema: undefined };`,
  );
  f.configure({ dialect: "./no-resolver.mjs" });
  assert.match(
    (await failure()).message,
    /Dialect "fixture-dialect" does not support semantic schema resolution/,
  );
  assert.deepEqual(f.calls, []);
});

test("codegen preflights selected contracts and plugin exports before reading the schema", async (t) => {
  const f = await fixture(t);
  f.put(
    "incompatible.mjs",
    `import fixture from "./generator.mjs";
    export const generator = { ...fixture, descriptor: { ...fixture.descriptor,
      input: { id: "fixture/application", versions: [2] } } };`,
  );
  f.put("invalid.mjs", "export const generator = {};");
  f.put("no-export.mjs", "export const unrelated = {};");
  for (const [plugin, code, detail] of [
    [
      "./incompatible.mjs",
      "incompatible-contract",
      /Mapper profile "primary".*fixture\/application@1.*versions 2/,
    ],
    ["./invalid.mjs", "invalid-plugin", /Generator "second"/],
    ["./no-export.mjs", "plugin-load-failed", /Generator "second".*named generator export/],
    ["./must-not-load.mjs", "plugin-load-failed", /Generator "second".*unexpected module load/],
  ] as const) {
    f.configure({
      generators: {
        first: f.settings.generators.first,
        second: { ...f.settings.generators.second, plugin },
      },
    });
    const result = await Effect.runPromise(Effect.result(f.run()));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "CodegenError");
    assert.equal(result.failure.code, code);
    assert.match(result.failure.message, detail);
  }
  assert.deepEqual(f.calls, []);
});

test("codegen reports plugin-owned option errors and retains structured generation failures", async (t) => {
  const f = await fixture(t);
  for (const [mapperOptions, generatorOptions, code, detail] of [
    [false, "first.txt", "invalid-options", /Mapper profile "primary".*expected a profile label/],
    ["primary", false, "invalid-options", /Generator "first".*expected a filename/],
    ["primary", "fail", "fixture-failed", /Generator "first".*fixture rendering failed/],
    ["primary", "diagnostic", "fixture-fatal", /Generator "first".*fixture-fatal/],
    ["primary", "../invalid.txt", "invalid-result", /Generator "first"/],
  ] as const) {
    f.calls.length = 0;
    f.configure({
      generators: { first: { ...f.settings.generators.first, options: generatorOptions } },
      mappers: { primary: { ...f.settings.mappers.primary, options: mapperOptions } },
    });
    const result = await Effect.runPromise(Effect.result(f.run()));
    assert.ok(Result.isFailure(result));
    const error = result.failure;
    assert.equal(error._tag, "CodegenError");
    assert.equal(error.code, code);
    assert.match(error.message, detail);
    if (code === "invalid-options") {
      assert.equal(error.path, "decodeOptions");
      assert.ok(!f.calls.some((call) => call.startsWith("generate:")));
      if (mapperOptions === false) {
        assert.ok(!f.calls.some((call) => call.startsWith("map:")));
      }
    } else if (code === "fixture-failed") {
      assert.equal(error.path, "file");
      assert.equal(error.diagnostics?.[0]?.code, "rendering-warning");
    } else if (code === "fixture-fatal") {
      assert.equal(error.diagnostics?.[0]?.severity, "error");
    }
  }
});

test("CLI codegen reads config-relative schema parts and runs all configured generators", async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.project, "parts/sub"), { recursive: true });
  f.put("parts/sub/z.uncut.sql", "nested");
  f.put("parts/a.uncut.sql", "top");
  f.put("parts/ignored.sql", "ignored");
  f.configure({ schema: "./parts" });

  const result = f.invoke(["codegen"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.deepEqual(result.stderr.trimEnd().split("\n"), [
    'Warning [resolved] Dialect "fixture-dialect": resolved ("fixture_catalog"."fixture_table")',
    'Warning [mapped] Mapper profile "primary": mapped ("fixture_catalog"."fixture_table")',
    'Warning [first.txt] Generator "first": primary:top,nested ("fixture_catalog"."fixture_table")',
    'Warning [second.txt] Generator "second": primary:top,nested ("fixture_catalog"."fixture_table")',
    'Warning [mapped] Mapper profile "secondary": mapped ("fixture_catalog"."fixture_table")',
    'Warning [third.txt] Generator "third": secondary:top,nested ("fixture_catalog"."fixture_table")',
  ]);
  assert.ok(!readdirSync(f.project).includes("out"));
});

test("CLI codegen selects one generator and accepts stdin and a dialect override", async (t) => {
  const f = await fixture(t);
  f.configure({
    dialect: "./must-not-load.mjs",
    generators: {
      first: f.settings.generators.first,
      third: { ...f.settings.generators.third, plugin: "./must-not-load.mjs" },
    },
    schema: "./missing.sql",
  });

  const result = f.invoke(
    ["--dialect=./project/dialect.mjs", "codegen", "first", "--schema", "-"],
    "from stdin",
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Generator "first": primary:from stdin/);
  assert.doesNotMatch(result.stderr, /Generator "third"|Mapper profile "secondary"/);
  assert.ok(!readdirSync(f.project).includes("out"));
});

test("CLI lists codegen in help and reports invalid invocations as usage errors", async (t) => {
  const f = await fixture(t);
  const rootHelp = f.invoke(["--help"]);
  assert.equal(rootHelp.status, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /codegen\s+Run configured code generators/);
  const help = f.invoke(["codegen", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, "");
  assert.match(help.stdout, /uncutsql codegen \[flags\] \[<generator>\]/);
  assert.match(help.stdout, /--schema/);

  for (const args of [
    ["codegen", "first", "second"],
    ["codegen", "--check"],
  ]) {
    const result = f.invoke(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage:.*uncutsql codegen/);
  }
});

test("CLI codegen reports selection and qualified generation failures with exit status 1", async (t) => {
  const f = await fixture(t);
  const unknown = f.invoke(["codegen", "unknown"]);
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /Unknown generator "unknown"/);

  f.configure({
    generators: {
      first: f.settings.generators.first,
      second: { ...f.settings.generators.second, options: "fail" },
    },
  });
  const failure = f.invoke(["codegen"]);
  assert.equal(failure.status, 1, failure.stderr);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /^Generator "second": fixture rendering failed\n/);
  assert.match(
    failure.stderr,
    /Warning \[rendering-warning\].*"fixture_catalog"\."fixture_schema"\."fixture_table"\."fixture_column"/,
  );
  assert.doesNotMatch(failure.stderr, /Usage:/);
  assert.ok(!readdirSync(f.project).includes("out"));
});
