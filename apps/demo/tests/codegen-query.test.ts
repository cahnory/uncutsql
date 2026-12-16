// The generator of @uncutsql/generator-query writes, from the project's mapper, the graph schema
// module graphSchemaFromSql derives from the same SQL and profile; definitions typed by it compile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect, Result } from "effect";

import { generator, graphSchemaFromSql, renderGraphSchemaModule } from "@uncutsql/generator-query";
import type { GraphSchema } from "@uncutsql/query";
import { dialect } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

const sql = `
CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL CONSTRAINT customer REFERENCES accounts (id),
  total INTEGER NOT NULL
);
`;

const check = `
import { database } from "@uncutsql/query";
import type { ParamsOf } from "@uncutsql/query";

import { schema } from "./graph-schema.ts";
import type { AccountsId } from "./graph-schema.ts";

const db = database(schema);
export const orders = db.query({
  account: {
    from: "accounts",
    onMissing: "fail",
    select: { email: "email", spent: { sum: "orders/total" } },
    where: { eq: ["email", { param: "email" }] },
  },
});
// @ts-expect-error A column the table does not have.
db.query({ a: { from: "accounts", select: { name: "name" } } });

// The params take the mapper's types: the branded key, not a plain bigint.
const byId = db.query({
  a: { from: "accounts", select: { email: "email" }, where: { eq: ["id", { param: "id" }] } },
});
declare const id: AccountsId;
export const params: ParamsOf<typeof byId> = { id };
// @ts-expect-error A plain bigint is not an account key.
export const plain: ParamsOf<typeof byId> = { id: 1n };
`;

test("the query generator writes the graph schema module graphSchemaFromSql derives", async (t) => {
  const profile = { runtime: "bigint" } as const;
  const generated = await Effect.runPromise(
    Effect.gen(function* () {
      const structural = yield* dialect.parse(sql).pipe(Effect.flatMap(dialect.toDatabaseSchema));
      const { schema: semantic } = yield* dialect.resolveSemanticSchema!(structural);
      const { schema } = yield* mapper.map(semantic, profile);
      return yield* generator.generate(schema, {});
    }),
  );
  const [artifact] = generated.artifacts;
  assert.equal(artifact?.path, "graph-schema.ts");
  const derived = await Effect.runPromise(
    graphSchemaFromSql(dialect, sql, { mapper, typescript: profile }),
  );
  assert.equal(artifact.content, Result.getOrThrow(renderGraphSchemaModule(derived)));
  // The generator describes the schema it writes without depending on @uncutsql/query: the schema
  // must still be the input the package takes.
  const input: GraphSchema = derived.schema;
  assert.equal(input.dialect, "sqlite");

  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-query-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(join(cwd, artifact.path), artifact.content);
  writeFileSync(join(cwd, "check.ts"), check);
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "check.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
