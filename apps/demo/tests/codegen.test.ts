import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { Dialect, SemanticColumn } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-kysely";
import { dialect } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

const example = fileURLToPath(new URL("../examples/codegen", import.meta.url));

test("codegen demo generates offline and runs Kysely queries and an Effect SQL repository", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-kysely-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  cpSync(example, cwd, { filter: (path) => !path.endsWith("/generated"), recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.resolve("@uncutsql/cli/bin")), "codegen", ...args],
      { cwd, encoding: "utf8" },
    );
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.match(initial.stderr, /order_counts.*omitted/);
  const dbFile = join(cwd, "generated/database.ts");
  const branded = readFileSync(dbFile, "utf8");
  assert.match(branded, /customer_id": AccountsId/);
  assert.doesNotMatch(branded, /interface Order_counts/);
  assert.doesNotMatch(readFileSync(join(cwd, "generated/plain.ts"), "utf8"), /\bBrand\b/);
  assert.equal(run("--check").status, 0);
  const compile = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "queries.ts",
      "effect-sql.ts",
      "zod-input.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  appendFileSync(
    join(cwd, "schema/orders.uncut.sql"),
    "\nCREATE TABLE notes (body TEXT NOT NULL);\n",
  );
  assert.equal(run("db", "--check").status, 1);
  assert.equal(readFileSync(dbFile, "utf8"), branded);
  assert.equal(run().status, 0);
  assert.equal(run("--check").status, 0);
  assert.match(readFileSync(dbFile, "utf8"), /interface NotesTable/);
  assert.equal(existsSync(join(cwd, "migrations")), false);

  const exercise = spawnSync(process.execPath, ["exercise.ts"], { cwd, encoding: "utf8" });
  assert.equal(exercise.status, 0, exercise.stderr);
  const effectSql = spawnSync(process.execPath, ["effect-sql.ts"], { cwd, encoding: "utf8" });
  assert.equal(effectSql.status, 0, effectSql.stderr);
  const zodInput = spawnSync(process.execPath, ["zod-input.ts"], { cwd, encoding: "utf8" });
  assert.equal(zodInput.status, 0, zodInput.stderr);
});

test("a second dialect with equivalent key facts produces identical application and Kysely types", () => {
  const known = <T>(value: T) => ({ status: "known", value }) as const;
  const identity = { catalog: "main", name: "accounts" };
  const id: SemanticColumn = {
    computed: known(null),
    default: known("none"),
    identity: { key: "id", table: identity },
    identityGeneration: known("by-default"),
    insert: {
      allowed: known(true),
      explicitNull: known("generates-value"),
      omission: known("allowed"),
    },
    name: "id",
    readNullable: known(false),
    type: {
      declared: known({
        kind: "integer",
        maximum: "9223372036854775807",
        minimum: "-9223372036854775808",
        precision: { digits: 64, radix: 2 },
      }),
      enforcement: known("enforced"),
      possibleValues: known([{ kind: "integer" }]),
    },
    update: { allowed: known(true), explicitNull: known("rejected") },
  };
  const synthetic: Required<Pick<Dialect<never, never>, "resolveSemanticSchema">> = {
    resolveSemanticSchema: () =>
      Effect.succeed({
        diagnostics: [],
        schema: {
          dialect: "sqlite",
          relations: [
            {
              columns: [id],
              foreignKeys: [],
              identity,
              keys: [{ columns: ["id"], kind: "primary" }],
              kind: "table",
              name: "accounts",
              status: "resolved",
            },
          ],
        },
      }),
  };
  const structural = Effect.runSync(
    dialect
      .parse("CREATE TABLE accounts(id INTEGER PRIMARY KEY)")
      .pipe(Effect.flatMap(dialect.toDatabaseSchema)),
  );
  const outputs = [dialect, synthetic].map((source) =>
    Effect.runSync(
      Effect.gen(function* () {
        const { schema } = yield* source.resolveSemanticSchema(structural);
        const mapped = yield* mapper.map(schema, {});
        const kysely = yield* generator.generate(mapped.schema, {});
        return { kysely, mapped };
      }),
    ),
  );
  assert.deepEqual(outputs[0], outputs[1]);
  const nominal = outputs[0]!.mapped.schema.namedTypes[0]!;
  assert.ok(nominal.value.kind === "brand");
  assert.equal(
    nominal.value.identity,
    JSON.stringify(["column", null, "main", null, "accounts", "id"]),
  );
});
