import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import {
  schema as mysqlSchema,
  resolveSemanticSchema,
  toDatabaseSchema,
  trivia,
} from "@uncutsql/mysql";
import { decodeTypeScriptApplicationSchema, mapper } from "@uncutsql/typescript";

const example = fileURLToPath(new URL("../examples/codegen-mysql", import.meta.url));

test("MySQL codegen demo generates offline, matches checked-in outputs and compiles", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-codegen-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  cpSync(example, cwd, { recursive: true });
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

  const check = run("--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);

  rmSync(join(cwd, "generated"), { force: true, recursive: true });
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.match(initial.stderr, /mysql\.view\.unsupported.*`order_totals`.*omitted/);
  for (const file of ["database.ts", "models.ts", "schemas.ts"]) {
    assert.equal(
      readFileSync(join(cwd, "generated", file), "utf8"),
      readFileSync(join(example, "generated", file), "utf8"),
      file,
    );
  }
  const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
  assert.match(database, /"id": Generated<AccountsId>/);
  assert.match(database, /"id": Generated<OrdersId>/);
  assert.match(database, /"active": Generated<number>/);
  assert.match(database, /"display_name": GeneratedAlways<string \| null>/);
  assert.match(database, /"customer_id": AccountsId;/);
  assert.match(database, /"reviewer_id": Generated<AccountsId \| null>/);
  assert.match(database, /"total": string;/);
  assert.match(database, /"score": Generated<number>/);
  assert.match(database, /"plan": Generated<"free" \| "pro">/);
  assert.match(database, /\[\\"column\\",null,null,null,\\"accounts\\",\\"id\\"\]/);
  const models = readFileSync(join(cwd, "generated/models.ts"), "utf8");
  const schemas = readFileSync(join(cwd, "generated/schemas.ts"), "utf8");
  assert.match(
    models,
    /\["email"\]: sqlField\(Schema\.String, Schema\.String\.check\(Schema\.isMaxCodePoints\(320\)\)/,
  );
  assert.match(
    models,
    /\["customer_id"\]: sqlField\(AccountsId, AccountsId\.check\(Schema\.isInt\(\), Schema\.isGreaterThanOrEqualTo\(0\), Schema\.isLessThanOrEqualTo\(4294967295\)\)/,
  );
  assert.match(
    models,
    /\["total"\]: sqlField\(Schema\.String, Schema\.String\.check\(Schema\.isPattern\(/,
  );
  assert.match(
    models,
    /\["score"\]: sqlField\(Schema\.Finite, Schema\.optionalKey\(Schema\.Finite\)/,
  );
  assert.match(schemas, /\["email"\]: z\.string\(\)\.check\(z\.maxLength\(320\)\)/);
  assert.match(
    schemas,
    /\["customer_id"\]: AccountsId\.check\(z\.int\(\), z\.gte\(0\), z\.lte\(4294967295\)\)/,
  );
  assert.match(schemas, /\["total"\]: z\.string\(\)\.check\(z\.regex\(/);
  assert.match(schemas, /\["score"\]: z\.exactOptional\(z\.number\(\)\)/);
  assert.doesNotMatch(database, /order_totals/i);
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
});

test("MySQL type limits survive the TypeScript contract", async () => {
  const sql = ["accounts", "orders"]
    .map((name) => readFileSync(join(example, "schema", `${name}.uncut.sql`), "utf8"))
    .join("\n");
  const items = Effect.runSync(document(mysqlSchema, trivia).decode(sql));
  const model = Effect.runSync(toDatabaseSchema(items));
  const semantic = Effect.runSync(resolveSemanticSchema(model));
  const config = JSON.parse(readFileSync(join(example, "uncutsql.config.json"), "utf8"));
  const { schema: contract } = await Effect.runPromise(
    mapper.map(semantic.schema, config.mappers.application.options),
  );

  const columnOf = (tableName: string, columnName: string) => {
    const table = contract.relations.find(
      (relation) => relation.status === "mapped" && relation.propertyName === tableName,
    );
    assert.ok(table?.status === "mapped", tableName);
    const column = table.columns.find((item) => item.propertyName === columnName);
    assert.ok(column, `${tableName}.${columnName}`);
    return column;
  };
  const limitedInsertOf = (tableName: string, columnName: string) => {
    const insert = columnOf(tableName, columnName).insert;
    assert.ok(insert.allowed, `${tableName}.${columnName}`);
    const value = insert.value;
    assert.ok(value.kind === "limited", `${tableName}.${columnName}`);
    return value;
  };

  assert.deepEqual(limitedInsertOf("accounts", "email").limits, { maxLength: 320 });
  assert.deepEqual(limitedInsertOf("accounts", "public_id").limits, { maxLength: 36 });
  assert.deepEqual(columnOf("accounts", "initial").insert, {
    allowed: true,
    omission: "allowed",
    value: { kind: "literal", value: "" },
  });
  assert.deepEqual(columnOf("orders", "code").insert, {
    allowed: true,
    omission: "allowed",
    value: { kind: "literal", value: "" },
  });
  assert.deepEqual(limitedInsertOf("orders", "customer_id").limits, {
    integer: true,
    maximum: "4294967295",
    minimum: "0",
  });
  assert.deepEqual(limitedInsertOf("orders", "total").limits, {
    decimal: { digits: 12, scale: 2 },
  });
  assert.deepEqual(columnOf("accounts", "email").select, { kind: "primitive", name: "string" });
  assert.deepEqual(columnOf("orders", "score").select, { kind: "primitive", name: "number" });
  assert.deepEqual(columnOf("orders", "score").insert, {
    allowed: true,
    omission: "allowed",
    value: { kind: "primitive", name: "number" },
  });
  assert.deepEqual(columnOf("orders", "note").insert, {
    allowed: true,
    omission: "allowed",
    value: {
      kind: "union",
      members: [{ kind: "primitive", name: "string" }, { kind: "null" }],
    },
  });
  assert.deepEqual(await Effect.runPromise(decodeTypeScriptApplicationSchema(contract)), contract);
});

// The examples assert on import, against the checked-in outputs that the test above keeps current.
test("the MySQL insert schemas refuse values the column types cannot hold", async () => {
  await import("../examples/codegen-mysql/effect-sql.ts");
  await import("../examples/codegen-mysql/zod-input.ts");
});
