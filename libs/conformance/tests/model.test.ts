// Self-tests of the model checks on a synthetic dialect: `t(a,b);u(c)` declares tables and columns.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { modelConformance } from "../src/index.ts";
import type { DialectUnderTest, SchemaFixture } from "../src/index.ts";
import { checkFormatting, checkModel } from "../src/model.ts";

interface Table {
  readonly columns: readonly string[];
  readonly name: string;
}
type Ast = readonly Table[];

const parse = (text: string): Effect.Effect<Ast, Error> =>
  Effect.try({
    catch: () => new Error(`cannot parse ${text}`),
    try: () =>
      text
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map((part) => {
          const match = /^(\w+)\s*\(([\w\s,]*)\)$/.exec(part);
          if (!match) {
            throw new Error(part);
          }
          const columns = (match[2] ?? "").split(",").map((column) => column.trim());
          return { columns, name: match[1] ?? "" };
        }),
  });

const table = ({ columns, name }: Table): DatabaseTable => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: null,
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});

const synthetic = (
  fromDatabaseSchema: (model: DatabaseSchema) => Effect.Effect<Ast, Error>,
  schemas: readonly SchemaFixture[],
): DialectUnderTest<Ast, string> => ({
  dialect: {
    encodeMigration: (plan) => Effect.succeed(plan),
    format: (ast) =>
      Effect.succeed(ast.map((item) => `${item.name}(${item.columns.join(", ")})`).join(";\n")),
    lowerMigration: () => Effect.succeed(""),
    name: "synthetic",
    parse,
    toDatabaseSchema: (ast) => Effect.succeed({ tables: ast.map(table) }),
  },
  fromDatabaseSchema,
  schemas,
});

const restore = (model: DatabaseSchema): Effect.Effect<Ast, Error> =>
  Effect.succeed(
    model.tables.map((item) => ({
      columns: item.columns.map((column) => column.name),
      name: item.name,
    })),
  );

/** Restores every table without its last column. */
const dropColumn = (model: DatabaseSchema): Effect.Effect<Ast, Error> =>
  Effect.map(restore(model), (ast) =>
    ast.map((item) => ({ ...item, columns: item.columns.slice(0, -1) })),
  );

const schemas: readonly SchemaFixture[] = [
  { file: "one.sql", text: "t(a, b)" },
  { file: "two.sql", text: "t(a);  u(b,c)" },
];

modelConformance("synthetic", synthetic(restore, schemas));

test("a dialect whose fromDatabaseSchema drops a column fails the model check", () => {
  const subject = synthetic(dropColumn, schemas);
  const [fixture] = schemas;
  assert.ok(fixture);
  assert.throws(() => checkModel(subject, fixture), /one\.sql: restored model/);
  // Formatting does not involve the model and still passes.
  checkFormatting(subject, fixture);
});

test("a dialect whose format loses a column fails the formatting check", () => {
  const subject = synthetic(restore, schemas);
  const lossy: DialectUnderTest<Ast, string> = {
    ...subject,
    dialect: {
      ...subject.dialect,
      format: (ast) =>
        subject.dialect.format(ast.map((item) => ({ ...item, columns: item.columns.slice(1) }))),
    },
  };
  const [fixture] = schemas;
  assert.ok(fixture);
  assert.throws(() => checkFormatting(lossy, fixture), /one\.sql: parse → format → parse/);
});

test("the model check rejects a restored model that is not a valid database model", () => {
  const subject = synthetic(restore, schemas);
  const invalid: DialectUnderTest<Ast, string> = {
    ...subject,
    dialect: {
      ...subject.dialect,
      toDatabaseSchema: () =>
        Effect.succeed({ tables: [table({ columns: ["a", "a"], name: "t" })] }),
    },
  };
  const [fixture] = schemas;
  assert.ok(fixture);
  assert.throws(() => checkModel(invalid, fixture));
});
