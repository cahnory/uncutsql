import assert from "node:assert/strict";
import { test } from "node:test";

import { Result } from "effect";
import ts from "typescript";

import { CodegenError } from "@uncutsql/core";

import {
  constStatement,
  printNode,
  typeScriptApplicationContract,
  walkMappedModule,
} from "../src/index.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptNamedType,
  TypeScriptRelation,
  TypeScriptValueType,
} from "../src/index.ts";

const { factory } = ts;

const primitive = { kind: "primitive", name: "string" } as const;
const named = (id: string) => ({ id, kind: "named" }) as const;
const namedType = (id: string, name: string, value: TypeScriptNamedType["value"] = primitive) =>
  ({ id, name, value }) satisfies TypeScriptNamedType;
const column = (
  propertyName: string,
  select: TypeScriptValueType = primitive,
): TypeScriptColumn => ({
  database: { declared: { status: "unknown" } },
  identity: { key: propertyName, table: { name: "t", schema: "s" } },
  insert: { allowed: false },
  propertyName,
  select,
  update: { allowed: false },
});
const table = (propertyName: string, columns: readonly TypeScriptColumn[] = []) =>
  ({
    columns,
    foreignKeys: [],
    identity: { name: propertyName, schema: "s" },
    keys: [],
    kind: "table",
    propertyName,
    status: "mapped",
  }) satisfies TypeScriptRelation;
const schemaOf = (
  namedTypes: readonly TypeScriptNamedType[],
  relations: readonly TypeScriptRelation[] = [],
): TypeScriptApplicationSchema => ({
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract: typeScriptApplicationContract,
  diagnostics: [],
  dialect: "postgresql",
  namedTypes,
  relations,
});

/** Walk with a renderer: primitive -> `P`, array -> `A(element)`, union -> `U(members)`. */
const walk = (schema: TypeScriptApplicationSchema, reserved: readonly string[] = []) => {
  const result = Result.getOrThrow(
    walkMappedModule({
      declareNamed: (alias, rendered) => [constStatement(alias, rendered)],
      prefix: "test",
      renderTable: ({ alias, columns }, render) =>
        Result.map(
          Result.all(
            columns.map((item) =>
              render(item.select, [{ identity: item.identity, kind: "column" }]),
            ),
          ),
          (elements) => [constStatement(alias, factory.createArrayLiteralExpression(elements))],
        ),
      renderValue: (value, _subjects, render) => {
        switch (value.kind) {
          case "array":
            return Result.map(render(value.element), (element) =>
              factory.createCallExpression(factory.createIdentifier("A"), undefined, [element]),
            );
          case "union":
            return Result.map(Result.all(value.members.map(render)), (members) =>
              factory.createCallExpression(factory.createIdentifier("U"), undefined, members),
            );
          default:
            return Result.succeed(factory.createIdentifier("P"));
        }
      },
      reserved,
      schema,
    }),
  );
  return {
    declarations: result.declarations.map((group) => group.map(printNode).join(" ")),
    tables: result.tables.map(({ alias, table: item }) => `${alias}:${item.propertyName}`),
  };
};

const failure = (run: () => unknown): CodegenError => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof CodegenError);
    return error;
  }
  throw new Error("Expected an error.");
};

test("tables, columns and named types sort by code point, not UTF-16 unit", () => {
  // U+1F600 is the surrogate pair D83D DE00, which sorts before U+FF21 by UTF-16 units.
  const astral = "\u{1F600}";
  const wide = "Ａ";
  const result = walk(
    schemaOf(
      [namedType(`n${astral}`, "Astral"), namedType(`n${wide}`, "Wide")],
      [table(astral, [column(astral, named(`n${wide}`)), column(wide)]), table(wide), table("a")],
    ),
  );
  assert.deepEqual(result.tables, ["A:a", "_:" + wide, "__:" + astral]);
  // The astral table's columns are wide, then astral (which uses the named type).
  assert.deepEqual(result.declarations, [
    "const A = [];",
    "const _ = [];",
    "const Wide = P;",
    "const __ = [P, Wide];",
    "const Astral = P;",
  ]);
});

test("each named type is declared once, before the table that first uses it", () => {
  const result = walk(
    schemaOf(
      [namedType("a", "Alpha"), namedType("b", "Beta", { element: named("a"), kind: "array" })],
      [
        table("x", [column("c1", named("b")), column("c2", named("a"))]),
        table("y", [column("c", named("b"))]),
      ],
    ),
  );
  assert.deepEqual(result.declarations, [
    "const Alpha = P;",
    "const Beta = A(Alpha);",
    "const X = [Beta, Alpha];",
    "const Y = [Beta];",
  ]);
});

test("unused named types follow all tables in id order", () => {
  const result = walk(
    schemaOf(
      [namedType("z", "Zed"), namedType("m", "Em"), namedType("used", "Used")],
      [table("t", [column("c", named("used"))])],
    ),
  );
  assert.deepEqual(result.declarations, [
    "const Used = P;",
    "const T = [Used];",
    "const Em = P;",
    "const Zed = P;",
  ]);
});

test("aliases avoid reserved names and each other", () => {
  const result = walk(
    schemaOf(
      [namedType("1", "Schema"), namedType("2", "Thing")],
      [table("Thing"), table("thing"), table("Schema")],
    ),
    ["Schema"],
  );
  assert.deepEqual(result.declarations, [
    "const Schema_3 = [];",
    "const Thing_2 = [];",
    "const Thing_3 = [];",
    "const Schema_2 = P;",
    "const Thing = P;",
  ]);
  assert.deepEqual(result.tables, ["Schema_3:Schema", "Thing_2:Thing", "Thing_3:thing"]);
});

test("a duplicate named type id is reported with no subjects", () => {
  const error = failure(() => walk(schemaOf([namedType("a", "A"), namedType("a", "B")])));
  assert.equal(error.code, "test-duplicate-type");
  assert.equal(error.message, 'Duplicate named type "a".');
  assert.deepEqual(error.diagnostics, [
    {
      code: "test-duplicate-type",
      message: 'Duplicate named type "a".',
      severity: "error",
      subjects: [],
    },
  ]);
});

test("a missing named type is reported with the use-site subjects", () => {
  const item = column("c", named("gone"));
  const error = failure(() => walk(schemaOf([], [table("t", [item])])));
  assert.equal(error.code, "test-missing-type");
  assert.equal(error.message, 'Unknown named type "gone".');
  assert.deepEqual(error.diagnostics?.[0]?.subjects, [{ identity: item.identity, kind: "column" }]);
});

test("a cyclic named type is reported with the use-site subjects", () => {
  const item = column("c", named("a"));
  const error = failure(() =>
    walk(
      schemaOf([namedType("a", "A", { element: named("a"), kind: "array" })], [table("t", [item])]),
    ),
  );
  assert.equal(error.code, "test-cyclic-type");
  assert.equal(error.message, 'Cyclic named type "a".');
  assert.deepEqual(error.diagnostics?.[0]?.subjects, [{ identity: item.identity, kind: "column" }]);
  const unused = failure(() =>
    walk(schemaOf([namedType("a", "A", { element: named("a"), kind: "array" })])),
  );
  assert.deepEqual(unused.diagnostics?.[0]?.subjects, []);
});

test("a duplicate table property is reported with the relation subject", () => {
  const second = table("t");
  const error = failure(() => walk(schemaOf([], [table("t"), second])));
  assert.equal(error.code, "test-duplicate-table");
  assert.equal(error.message, 'Duplicate table property "t".');
  assert.deepEqual(error.diagnostics?.[0]?.subjects, [
    { identity: second.identity, kind: "relation" },
  ]);
});

test("a duplicate column property is reported with the column subject", () => {
  const second = column("c");
  const error = failure(() => walk(schemaOf([], [table("t", [column("c"), second])])));
  assert.equal(error.code, "test-duplicate-column");
  assert.equal(error.message, 'Duplicate column property "c".');
  assert.deepEqual(error.diagnostics?.[0]?.subjects, [
    { identity: second.identity, kind: "column" },
  ]);
});
