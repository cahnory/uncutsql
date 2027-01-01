import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, Dialect, ExtractedPart, ExtractResult } from "@uncutsql/core";

import { writeExtractedSchema } from "../src/extract.ts";
import { readSchemaDocuments } from "../src/schema-input.ts";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const effect = JSON.stringify(import.meta.resolve("effect"));
const adoptHint =
  "For an untracked database, generate the first migration from this schema, then run adopt at migration 1.";
const noAdopt = (path: string) =>
  `Extracted schema to ${path}. This driver cannot adopt an existing database yet: generate migrations from this schema and apply them to a new database; applying them to this database is not supported.\n`;

// The fake driver returns `result.json` and records the options it receives.
const fixture = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-extract-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (file: string, content: string) => writeFileSync(join(cwd, file), content);
  const driver = (adopt: boolean) => `
    import { readFileSync, writeFileSync } from "node:fs";
    import { Effect } from ${effect};
    export const executor = {
      dialect: "fixture",
      apply: () => Effect.void,
      checkpoint: () => Effect.void,
      ${adopt ? "adopt: () => Effect.void," : ""}
      extract: (target, options) => Effect.sync(() => {
        writeFileSync("options.json", JSON.stringify(options));
        return JSON.parse(readFileSync("result.json", "utf8"));
      })
    };`;
  const dialect = (name: string, supported: boolean) => `
    import { Effect } from ${effect};
    export const dialect = {
      name: ${JSON.stringify(name)},
      ${supported ? 'managedSchemaRules: { noun: "Schema", predefined: ["public"] },' : ""}
      parse: Effect.succeed, format: Effect.succeed, toDatabaseSchema: Effect.succeed,
      lowerMigration: Effect.succeed, encodeMigration: Effect.succeed
    };`;
  put("driver.mjs", driver(false));
  put("adopting.mjs", driver(true));
  put("managed.mjs", dialect("managed", true));
  put("sqlite.mjs", dialect("sqlite", false));
  const configure = (config: object = {}) =>
    put("uncutsql.config.json", JSON.stringify({ driver: "./driver.mjs", ...config }));
  const returns = (result: ExtractResult) => put("result.json", JSON.stringify(result));
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "extract", "target", ...args], { cwd, encoding: "utf8" });
  const read = (file: string) => readFileSync(join(cwd, file), "utf8");
  configure();
  return { configure, cwd, invoke, read, returns };
};

const omitted: ExtractResult["omitted"] = [
  {
    category: "dependent",
    detail: "partitioned table public.events",
    kind: "table",
    name: "public.event_tags",
  },
  { category: "unmanaged", kind: "policy", name: "public.accounts.owner_only" },
  { category: "unsupported", kind: "partitioned table", name: "public.\u{1F600}" },
  { category: "unsupported", kind: "partitioned table", name: "public.ｚ" },
  {
    category: "unmanaged",
    detail: "enabled, forced",
    kind: "row-level security",
    name: "public.accounts",
  },
];
const lines = [
  "unsupported partitioned table public.ｚ",
  "unsupported partitioned table public.\u{1F600}",
  "unmanaged row-level security public.accounts (enabled, forced)",
  "unmanaged policy public.accounts.owner_only",
  "dependent table public.event_tags (depends on partitioned table public.events)",
].join("\n");
const parts = [
  { name: "a", sql: "A;\n" },
  { name: "b", sql: "B;\n" },
];

test("omissions without --allow-omissions write nothing and exit 1", (t) => {
  const f = fixture(t);
  f.returns({ notes: ["Not extracted: auth"], omitted, parts });
  for (const destination of ["schema", "-"]) {
    const result = f.invoke(destination);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      `Cannot extract 5 objects:\n${lines}\nRun again with --allow-omissions to write the schema without them.\n`,
    );
  }
  assert.equal(existsSync(join(f.cwd, "schema")), false);
});

test("--allow-omissions writes the parts and keeps diagnostics off stdout", (t) => {
  const f = fixture(t);
  f.returns({ notes: ["Not extracted: auth"], omitted, parts });
  const written = f.invoke("schema", "--allow-omissions");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stderr, `Omitted 5 objects:\n${lines}\n`);
  assert.equal(written.stdout, `${noAdopt("schema")}Not extracted: auth\n`);
  assert.equal(f.read("schema/a.uncut.sql"), "A;\n");
  const printed = f.invoke("-", "--allow-omissions");
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, "A;\n\nB;\n");
  assert.equal(printed.stderr, `Omitted 5 objects:\n${lines}\nNot extracted: auth\n`);
});

test("the success message depends on adopt; the flag is inert without omissions", (t) => {
  const f = fixture(t);
  f.returns({ omitted: [], parts });
  const without = f.invoke("one.sql", "--allow-omissions");
  assert.equal(without.status, 0, without.stderr);
  assert.equal(without.stdout, noAdopt("one.sql"));
  assert.equal(without.stderr, "");
  assert.equal(f.read("one.sql"), "A;\n\nB;\n");
  assert.deepEqual(JSON.parse(f.read("options.json")), {});
  f.configure({ driver: "./adopting.mjs" });
  const adopting = f.invoke("two.sql");
  assert.equal(adopting.status, 0, adopting.stderr);
  assert.ok(adopting.stdout.startsWith(`Extracted schema to two.sql.\n${adoptHint}`));
  f.returns({ omitted: [], parts: [] });
  assert.equal(f.invoke("empty").stdout, "Extracted empty schema to empty.\n");
});

test("managedSchemas is passed when configured and refused without support", (t) => {
  const f = fixture(t);
  f.returns({ omitted: [], parts });
  f.configure({ dialect: "./managed.mjs", managedSchemas: ["public", "app"] });
  const passed = f.invoke("-");
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(JSON.parse(f.read("options.json")), { managedSchemas: ["public", "app"] });
  rmSync(join(f.cwd, "options.json"));
  f.configure({ dialect: "./sqlite.mjs", managedSchemas: ["public"] });
  const refused = f.invoke("schema");
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, "managedSchemas is not supported by the sqlite dialect yet\n");
  assert.equal(existsSync(join(f.cwd, "options.json")), false);
  assert.equal(existsSync(join(f.cwd, "schema")), false);
});

const hashed = (name: string) => "~" + createHash("sha256").update(name).digest("hex");
const tree = (directory: string) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort();
const part = (...path: string[]) => ({ name: path.join("."), path, sql: `${path.join("/")}\n` });

test("path parts nest, and colliding stems are hashed in any order", async (t) => {
  const f = fixture(t);
  const nested = [
    part("0-schemas"),
    part("6-tables", "public", "Users"),
    part("6-tables", "public", "users"),
    part("6-tables", "public", "Orders"),
    part("6-tables", "App", "t"),
    part("6-tables", "app", "t"),
    part("6-tables", "app", "u"),
  ];
  const expected = [
    "0-schemas",
    `6-tables/public/${hashed("Users")}`,
    `6-tables/public/${hashed("users")}`,
    "6-tables/public/orders",
    `6-tables/${hashed("App")}/t`,
    `6-tables/${hashed("app")}/t`,
    `6-tables/${hashed("app")}/u`,
  ]
    .map((path) => `${path}.uncut.sql`)
    .sort();
  f.returns({ omitted: [], parts: nested });
  const result = f.invoke("schema");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(tree(join(f.cwd, "schema")), expected);
  assert.equal(
    f.read(`schema/6-tables/public/${hashed("Users")}.uncut.sql`),
    "6-tables/public/Users\n",
  );
  const reversed = join(f.cwd, "reversed");
  await Effect.runPromise(writeExtractedSchema("target", reversed, nested.toReversed()));
  assert.deepEqual(tree(reversed), expected);
  assert.match(f.invoke("schema").stderr, /Refusing to overwrite/);
});

test("a directory of extracted parts reads back to the model of the single file", async (t) => {
  // The CLI does not depend on @uncutsql/postgresql, so the dialect is loaded from its source. The
  // module is untyped here: the values that TypeScript cannot infer from it are annotated below.
  const postgresql = await import(new URL("../../postgresql/src/index.ts", import.meta.url).href);
  const { canonicalDatabaseSchema, dialect, restoreDefinitions, schemaParts, toDatabaseSchema } =
    postgresql;
  const cliDialect = dialect as Dialect<unknown, unknown>;
  const f = fixture(t);
  const sql = [
    "CREATE TABLE z_parent (id integer);",
    "CREATE TABLE m_child (b integer) INHERITS (z_parent);",
    "CREATE TABLE a_grand (c integer) INHERITS (m_child);",
    "CREATE TABLE z_events (day integer, id integer) PARTITION BY RANGE (day);",
    "CREATE TABLE m_year PARTITION OF z_events FOR VALUES FROM (0) TO (100) PARTITION BY RANGE (id);",
    "CREATE TABLE a_part PARTITION OF m_year FOR VALUES FROM (1) TO (10);",
    "CREATE INDEX z_events_id_idx ON ONLY z_events (id);",
    "CREATE INDEX m_year_id_idx ON ONLY m_year (id);",
    "CREATE INDEX a_part_id_idx ON a_part (id);",
    "ALTER INDEX m_year_id_idx ATTACH PARTITION a_part_id_idx;",
    "ALTER INDEX z_events_id_idx ATTACH PARTITION m_year_id_idx;",
  ].join("\n");
  // `readSchemaDocuments` hands back its statements as `unknown`; they are the dialect's own.
  const modelOf = (ast: unknown): Effect.Effect<DatabaseSchema> =>
    Effect.flatMap(toDatabaseSchema(ast), canonicalDatabaseSchema);
  const model: DatabaseSchema = await Effect.runPromise(
    Effect.flatMap(cliDialect.parse(sql), modelOf),
  );
  // Extract restores the index definitions the database reports before it writes the parts.
  const index = (name: string, table: string, column: string) => ({
    name,
    schema: "public",
    text: `CREATE INDEX ${name} ON public.${table} USING btree (${column})`,
  });
  const restored: { readonly model: DatabaseSchema; readonly refusals: unknown[] } =
    await Effect.runPromise(
      restoreDefinitions(model, {
        indexes: [
          index("z_events_id_idx", "z_events", "id"),
          index("m_year_id_idx", "m_year", "id"),
          index("a_part_id_idx", "a_part", "id"),
        ],
        partitionKeys: [
          { name: "z_events", schema: "public", text: "RANGE (day)" },
          { name: "m_year", schema: "public", text: "RANGE (id)" },
        ],
      }),
    );
  assert.deepEqual(restored.refusals, []);
  const parts: readonly ExtractedPart[] = await Effect.runPromise(schemaParts(restored.model));
  const directory = join(f.cwd, "schema");
  await Effect.runPromise(writeExtractedSchema("target", directory, parts));
  const single = join(f.cwd, "single.uncut.sql");
  writeFileSync(single, parts.map((part) => part.sql).join("\n"));
  const read = (path: string) =>
    Effect.runPromise(
      Effect.flatMap(readSchemaDocuments(cliDialect, path, Readable.from([])), ({ ast }) =>
        modelOf(ast),
      ),
    );
  assert.ok(tree(directory).length > 3, "each table has its own file");
  assert.deepEqual(await read(directory), await read(single));
  assert.deepEqual(await read(directory), model);
});

test("a failed write removes the new files and directories", async (t) => {
  const f = fixture(t);
  const destination = join(f.cwd, "schema");
  mkdirSync(destination);
  writeFileSync(join(destination, "blocked"), "");
  await assert.rejects(
    Effect.runPromise(
      writeExtractedSchema("target", destination, [part("a", "b", "c"), part("blocked", "d")]),
    ),
  );
  assert.deepEqual(readdirSync(destination), ["blocked"]);
});
