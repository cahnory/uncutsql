// Self-tests of the static replay checks on a synthetic dialect whose statements are
// `name(columns)`, `add name column` and `drop name`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import {
  checkDifference,
  checkEquivalence,
  checkReplay,
  registerReplayConformance,
  replayConformance,
  scriptPairs,
} from "../src/index.ts";
import type { Register, ReplayUnderTest, SchemaFixture } from "../src/index.ts";

type Statement =
  | { readonly columns: readonly string[]; readonly kind: "create"; readonly name: string }
  | { readonly column: string; readonly kind: "add"; readonly name: string }
  | { readonly kind: "drop"; readonly name: string };
type Ast = readonly Statement[];

const statement = (text: string): Statement => {
  const create = /^(\w+)\((\w+(?:,\w+)*)\)$/.exec(text);
  if (create) {
    return { columns: (create[2] ?? "").split(","), kind: "create", name: create[1] ?? "" };
  }
  const add = /^add (\w+) (\w+)$/.exec(text);
  if (add) {
    return { column: add[2] ?? "", kind: "add", name: add[1] ?? "" };
  }
  const drop = /^drop (\w+)$/.exec(text);
  if (drop) {
    return { kind: "drop", name: drop[1] ?? "" };
  }
  throw new Error(`cannot parse ${text}`);
};

const parse = (source: string): Effect.Effect<Ast, Error> =>
  Effect.try({
    catch: (error) => error as Error,
    try: () =>
      source
        .split("\n")
        .filter((line) => !line.startsWith("--"))
        .join("\n")
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map(statement),
  });

const table = (name: string, columns: readonly string[]): DatabaseTable => ({
  columns: columns.map((key) => ({ constraints: [], dataType: null, key, name: key })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});

const toDatabaseSchema = (ast: Ast): Effect.Effect<DatabaseSchema, Error> =>
  Effect.try({
    catch: (error) => error as Error,
    try: () => {
      const tables = new Map<string, readonly string[]>();
      for (const item of ast) {
        const columns = tables.get(item.name);
        if ((item.kind === "create") === (columns !== undefined)) {
          throw new Error(`${item.kind} ${item.name}: precondition`);
        }
        if (item.kind === "drop") {
          tables.delete(item.name);
        } else {
          tables.set(
            item.name,
            item.kind === "create" ? item.columns : [...(columns ?? []), item.column],
          );
        }
      }
      return { tables: [...tables].map(([name, columns]) => table(name, columns)) };
    },
  });

const create = (item: DatabaseTable): string =>
  `${item.name}(${item.columns.map((column) => column.name).join(",")})`;

const script = (before: DatabaseSchema, after: DatabaseSchema): string => {
  const names = (schema: DatabaseSchema) => new Set(schema.tables.map((item) => item.name));
  return [
    ...before.tables.filter((item) => !names(after).has(item.name)).map((i) => `drop ${i.name}`),
    ...after.tables.filter((item) => !names(before).has(item.name)).map(create),
  ].join(";\n");
};

const schemas: readonly SchemaFixture[] = [
  { file: "one.sql", text: "t(a,b)" },
  { file: "two.sql", text: "t(a);u(b,c)" },
];

const subject: ReplayUnderTest<Ast, string> = {
  dialect: {
    combineSchemas: (parts) => parts.flat(),
    encodeMigration: (plan) => Effect.succeed(plan),
    format: () => Effect.succeed(""),
    lowerMigration: (_migration, before, after) => Effect.succeed(script(before, after)),
    name: "synthetic",
    parse,
    toDatabaseSchema,
  },
  differences: [{ a: "t(a,b)", b: "t(b,a)", name: "column-order" }],
  equivalences: [{ a: "t(a);add t b", b: "t(a,b)", name: "add-column" }],
  fromDatabaseSchema: () => Effect.succeed([]),
  schemas,
};

/** Its teardown scripts do not parse. */
const noDrop: ReplayUnderTest<Ast, string> = {
  ...subject,
  dialect: {
    ...subject.dialect,
    lowerMigration: (_migration, before, after) =>
      Effect.succeed(script(before, after).replaceAll("drop ", "remove ")),
  },
};

const record = (
  tested: ReplayUnderTest<Ast, string>,
  notReplayableYet: Readonly<Record<string, string>>,
) => {
  const registered = new Map<string, () => Promise<void>>();
  const register: Register = (name, options, body) => {
    assert.equal(options.skip, false);
    registered.set(name, body);
  };
  registerReplayConformance("synthetic", tested, notReplayableYet, register);
  const body = (start: string) => {
    const found = [...registered].find(([name]) => name.startsWith(`synthetic: ${start}`));
    assert.ok(found, `no test ${start}`);
    return found[1]();
  };
  return { body, names: [...registered.keys()] };
};

replayConformance("synthetic", subject, {});

test("one test per fixture and pair, after the list check", () => {
  assert.deepEqual(record(subject, { "one.sql": "S3-1" }).names, [
    "synthetic: every notReplayableYet entry names a fixture",
    "synthetic: one.sql is not replayable yet (S3-1)",
    "synthetic: two.sql replays statically",
    "synthetic: equivalence/add-column replays statically",
    "synthetic: difference/column-order replays statically",
  ]);
});

test("a listed fixture that fails is expected; an unlisted one fails", async () => {
  const listed = record(noDrop, { "one.sql": "S3-2" });
  await listed.body("every");
  await listed.body("one.sql");
  await assert.rejects(listed.body("two.sql"), /two\.sql: up and teardown: parse: cannot parse/);
});

test("a listed fixture that passes fails", async () => {
  const listed = record(subject, {
    "difference/column-order": "S3-1",
    "equivalence/add-column": "S3-3",
    "one.sql": "S3-1",
  });
  for (const fixture of ["one.sql", "equivalence/add-column", "difference/column-order"]) {
    await assert.rejects(listed.body(fixture), /remove it from notReplayableYet/);
  }
});

test("a list key that matches no fixture fails", async () => {
  await assert.rejects(
    record(subject, { "gone.sql": "S3-1", "one.sql": "S3-1" }).body("every"),
    /stale notReplayableYet entries: gone\.sql$/,
  );
});

test("checkReplay reports the stage that differs or fails", async () => {
  const [fixture] = schemas;
  assert.ok(fixture);
  const empty = { ...subject, dialect: { ...subject.dialect } };
  empty.dialect.lowerMigration = () => Effect.succeed("");
  await assert.rejects(
    checkReplay(empty, fixture),
    /one\.sql: up: structures differ: TableRemoved/,
  );
  const keeps = { ...subject, dialect: { ...subject.dialect } };
  keeps.dialect.lowerMigration = (_migration, before, after) =>
    Effect.succeed(after.tables.length ? script(before, after) : "");
  await assert.rejects(checkReplay(keeps, fixture), /one\.sql: up and teardown: structures differ/);
});

test("a dialect without combineSchemas fails, even for a listed fixture", async () => {
  const { combineSchemas: _, ...dialect } = subject.dialect;
  const listed = record({ ...subject, dialect }, { "one.sql": "S3-1" });
  await assert.rejects(listed.body("one.sql"), /synthetic has no combineSchemas/);
});

test("equivalence and difference checks", async () => {
  const equal = { a: "t(a)", b: "t(a)", name: "same" };
  const different = { a: "t(a)", b: "t(b)", name: "other" };
  const broken = { a: "t(a)", b: "drop t;drop t", name: "broken" };
  await checkEquivalence(subject, equal);
  await checkDifference(subject, different);
  await assert.rejects(checkEquivalence(subject, different), /other: structures differ/);
  await assert.rejects(checkDifference(subject, equal), /same: structures are equal/);
  for (const check of [checkEquivalence, checkDifference]) {
    await assert.rejects(check(subject, broken), /broken\.b\.sql: toDatabaseSchema: drop t/);
  }
  const folded = {
    ...subject,
    dialect: { ...subject.dialect, normalizeSchema: () => Effect.succeed({ tables: [] }) },
  };
  await checkEquivalence(folded, different);
});

test("scriptPairs reads pairs by name and refuses unpaired or misnamed files", () => {
  const directory = mkdtempSync(join(tmpdir(), "replay-pairs-"));
  const url = pathToFileURL(directory);
  const write = (file: string) => {
    writeFileSync(join(directory, file), file);
  };
  try {
    for (const file of ["b.b.sql", "b.a.sql", "a.a.sql", "a.b.sql", "notes.md"]) {
      write(file);
    }
    assert.deepEqual(scriptPairs(url), [
      { a: "a.a.sql", b: "a.b.sql", name: "a" },
      { a: "b.a.sql", b: "b.b.sql", name: "b" },
    ]);
    write("c.b.sql");
    assert.throws(() => scriptPairs(url), /c\.b\.sql: unpaired, c\.a\.sql is missing/);
    rmSync(join(directory, "c.b.sql"));
    write("c.sql");
    assert.throws(() => scriptPairs(url), /c\.sql: not named/);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
