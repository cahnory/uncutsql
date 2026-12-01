import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { parseTarget } from "@uncutsql/duckdb-driver";

import { checkEngine, instanceOptions, serialize } from "../src/connection.ts";

const parse = (target: string) => Effect.runSync(parseTarget(target));
const refusal = (target: string) => Effect.runSync(Effect.flip(parseTarget(target))).message;

test("parseTarget refuses :memory:, an empty string and scheme prefixes", () => {
  for (const target of [
    ":memory:",
    "",
    "  ",
    "md:app",
    "s3://bucket/app.duckdb",
    "duckdb:app.duckdb",
    "file:app.duckdb",
  ]) {
    assert.equal(
      refusal(target),
      `expected the path of a DuckDB database file, got ${JSON.stringify(target)}`,
      target,
    );
  }
});

test("a Windows drive letter is a path, not a scheme", () => {
  assert.equal(parse("C:\\data\\app.duckdb"), resolve("C:\\data\\app.duckdb"));
  assert.equal(parse("c:/data/app.duckdb"), resolve("c:/data/app.duckdb"));
});

test("relative paths resolve against the working directory to the real path", () => {
  const cwd = realpathSync(process.cwd());
  assert.equal(parse("./app.duckdb"), join(cwd, "app.duckdb"));
  assert.equal(parse("app.duckdb"), join(cwd, "app.duckdb"));
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-duckdb-driver-"));
  try {
    const real = realpathSync(directory);
    writeFileSync(join(directory, "real.duckdb"), "");
    symlinkSync(join(real, "real.duckdb"), join(directory, "link.duckdb"));
    assert.equal(parse(join(directory, "link.duckdb")), join(real, "real.duckdb"));
    // A missing file resolves through its directory.
    assert.equal(parse(join(directory, "new.duckdb")), join(real, "new.duckdb"));
    // A missing directory keeps the resolved path; opening reports it.
    assert.equal(parse(join(directory, "none", "a.duckdb")), join(directory, "none", "a.duckdb"));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

const engineFailure = (state: Parameters<typeof checkEngine>[0]) =>
  Effect.runSync(Effect.flip(checkEngine(state))).message;

test("checkEngine accepts v2.0.1 with the instance options and no legacy parser", () => {
  Effect.runSync(checkEngine({ settings: instanceOptions, version: "v2.0.1" }));
});

test("checkEngine refuses another version, the legacy parser and a different setting", () => {
  assert.equal(
    engineFailure({ settings: instanceOptions, version: "v1.4.0" }),
    '@uncutsql/duckdb targets DuckDB 2.0.1 (version() is "v1.4.0")',
  );
  assert.equal(
    engineFailure({
      settings: { ...instanceOptions, enable_legacy_parser: "false" },
      version: "v2.0.1",
    }),
    "@uncutsql/duckdb targets DuckDB 2.0.1 (enable_legacy_parser is present in duckdb_settings())",
  );
  assert.equal(
    engineFailure({
      settings: { ...instanceOptions, enable_external_access: "true" },
      version: "v2.0.1",
    }),
    '@uncutsql/duckdb targets DuckDB 2.0.1 (enable_external_access is "true", expected "false")',
  );
  const { preserve_identifier_case: _, ...missing } = instanceOptions;
  assert.match(
    engineFailure({ settings: missing, version: "v2.0.1" }),
    /preserve_identifier_case is null/,
  );
});

test("the instance options disable extensions and external access and preserve case", () => {
  assert.deepEqual(instanceOptions, {
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    enable_external_access: "false",
    preserve_identifier_case: "preserve_case",
  });
});

test("serialize runs operations on one path in order and releases the path after a failure", async () => {
  const events: string[] = [];
  const step = (name: string, ms: number) =>
    Effect.promise(async () => {
      events.push(`${name} start`);
      await new Promise((done) => setTimeout(done, ms));
      events.push(`${name} end`);
    });
  await Promise.all([
    Effect.runPromise(serialize("/a", step("first", 30))),
    Effect.runPromise(Effect.exit(serialize("/a", Effect.fail("boom")))),
    Effect.runPromise(serialize("/a", step("third", 0))),
    Effect.runPromise(serialize("/b", step("other", 0))),
  ]);
  assert.deepEqual(events, [
    "first start",
    "other start",
    "other end",
    "first end",
    "third start",
    "third end",
  ]);
});
