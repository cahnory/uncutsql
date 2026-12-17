// Every definition the type tests, the README and the reference write runs: the types accept it, so the checker
// must too, and its SQL must run on SQLite and on PostgreSQL with the same result. A definition the
// types refuse (`@ts-expect-error`, or a README line marked `✗`) must be refused by the checker.
// The definitions are read from the source with the TypeScript parser: `types.check.ts` is
// compile-only and runs nothing. A value it only declares (`byId`) is tried both ways. Mutations
// run in a transaction that is rolled back, so each one sees the seeded database.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Cause, Data, Effect, Exit, Option } from "effect";
import ts from "typescript";

import { nativeServer } from "@uncutsql/postgresql/native-testing";

import type { ParamType } from "../src/check.ts";
import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import { postgresqlExecutor, sqliteExecutor } from "../src/index.ts";
import type { GraphExecutor, GraphSchema, SqlDialect } from "../src/index.ts";
import { catalogSql } from "./catalog.ts";
import { graphOf, postgresqlSql, sqliteSql } from "./fixtures.ts";
import { seedSql } from "./scenarios.ts";

const server = nativeServer();

type SchemaName = "catalog" | "main";

interface Definition {
  readonly kind: "mutation" | "query";
  /** The types refuse it. */
  readonly refused: boolean;
  readonly schema: SchemaName;
  readonly targets?: readonly SqlDialect[];
  /** The definition, once per way the values it only declares can be. */
  readonly values: readonly unknown[];
  readonly where: string;
}

// What the type tests declare without a value, both ways.
const declared: readonly Readonly<Record<string, unknown>>[] = [
  { byId: true, pageSize: 20 },
  { byId: false, pageSize: undefined },
];

const evaluate = (text: string, scope: Readonly<Record<string, unknown>>): unknown => {
  const js = ts.transpileModule(`export default (${text});`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as { default?: unknown } };
  // oxlint-disable-next-line no-new-func
  new Function("exports", "module", ...Object.keys(scope), js)(
    module.exports,
    module,
    ...Object.values(scope),
  );
  return module.exports.default;
};

/**
 * The definition, once per declared scope. `fragments`: the object literals declared before it
 * (`const fields = { ... } as const satisfies SelectOf<...>`), evaluated in order in each scope.
 */
const variants = (text: string, fragments: ReadonlyMap<string, string>): unknown[] => {
  const values = declared.map((declaredScope) => {
    const scope: Record<string, unknown> = { ...declaredScope };
    for (const [name, fragment] of fragments) {
      scope[name] = evaluate(fragment, scope);
    }
    return evaluate(text, scope);
  });
  const unique = new Map(values.map((value) => [JSON.stringify(value), value]));
  return [...unique.values()];
};

/**
 * The `x.query(...)` and `x.mutation(...)` calls of a source whose `x` is `database(schema, ...)`,
 * or a variable bound to one. `schemas` names the schema variables it knows.
 */
const definitionsOf = (
  file: string,
  text: string,
  schemas: Readonly<Record<string, SchemaName>>,
  /** A README marks a refused example on the lines after it, up to the next blank line. */
  markedAfter = false,
): Definition[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const databases = new Map<string, { schema: SchemaName; targets?: SqlDialect[] }>();
  const fragments = new Map<string, string>();
  const found: Definition[] = [];
  /** An object literal, under `as const`, `satisfies` and parentheses. */
  const isFragment = (node: ts.Expression): boolean =>
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
      ? isFragment(node.expression)
      : ts.isObjectLiteralExpression(node);
  const databaseOf = (node: ts.Expression) => {
    if (ts.isIdentifier(node)) {
      return databases.get(node.text);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "database"
    ) {
      const [schema, options] = node.arguments;
      const name =
        schema !== undefined && ts.isIdentifier(schema) ? schemas[schema.text] : undefined;
      if (name === undefined) {
        return undefined;
      }
      const targets =
        options === undefined
          ? undefined
          : (evaluate(options.getText(source), {}) as { targets?: SqlDialect[] }).targets;
      return { schema: name, ...(targets === undefined ? {} : { targets }) };
    }
    return undefined;
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const bound = databaseOf(node.initializer);
      if (bound !== undefined) {
        databases.set(node.name.text, bound);
      } else if (isFragment(node.initializer)) {
        fragments.set(node.name.text, node.initializer.getText(source));
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "query" || node.expression.name.text === "mutation")
    ) {
      const bound = databaseOf(node.expression.expression);
      const [argument] = node.arguments;
      if (bound !== undefined && argument !== undefined) {
        const statement = ts.findAncestor(node, ts.isStatement) ?? node;
        const end = markedAfter ? text.indexOf("\n\n", statement.getEnd()) : statement.getEnd();
        const written = text.slice(statement.getFullStart(), end === -1 ? text.length : end);
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push({
          kind: node.expression.name.text,
          refused: written.includes("@ts-expect-error") || written.includes("// ✗"),
          schema: bound.schema,
          ...(bound.targets === undefined ? {} : { targets: bound.targets }),
          values: variants(argument.getText(source), fragments),
          where: `${file}:${line}`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const typeTests = ["types.check.ts", "fragments.check.ts"].flatMap((name) =>
  definitionsOf(name, readFileSync(new URL(name, import.meta.url), "utf8"), {
    catalogSchema: "catalog",
    schema: "main",
  }),
);

/**
 * The examples of the README and the reference: each block's `db` is a database of the main schema,
 * or of the catalog for the tables only it holds (`articles`, `documents`, ...).
 */
const readme = [
  "README.md",
  ...readdirSync(new URL("../docs/", import.meta.url))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
].flatMap((name) =>
  [
    ...readFileSync(new URL(`../${name}`, import.meta.url), "utf8").matchAll(
      /```ts\n([\s\S]*?)```/g,
    ),
  ].flatMap((match, index) =>
    definitionsOf(
      `${name}#${index + 1}`,
      `const db = database(schema);\n${match[1]!}`,
      { schema: "main" },
      true,
    ),
  ),
);

const sqliteSchemas: Readonly<Record<SchemaName, GraphSchema>> = {
  catalog: graphOf("sqlite", catalogSql.sqlite),
  main: graphOf("sqlite", sqliteSql),
};

/** The schema a README example writes for: the one that holds the tables it names. */
const schemaOf = (definition: Definition): Definition => {
  const text = JSON.stringify(definition.values);
  const catalogOnly = Object.keys(sqliteSchemas.catalog.tables).some(
    (table) =>
      !Object.hasOwn(sqliteSchemas.main.tables, table) && new RegExp(`"/?${table}"`).test(text),
  );
  return catalogOnly ? { ...definition, schema: "catalog" } : definition;
};

const all = [...typeTests, ...readme.map(schemaOf)];

// ---------------------------------------------------------------------------

class Rollback extends Data.TaggedError("Rollback")<{ readonly result: unknown }> {}

/** A value for each param, as its position types it. */
const paramsOf = (types: ReadonlyMap<string, ParamType>) =>
  Object.fromEntries(
    [...types].map(([name, type]) => {
      const one =
        type.read?.as === "bigint"
          ? 1n
          : type.read?.as === "date"
            ? new Date(0)
            : { binary: new Uint8Array([1]), boolean: true, json: {}, number: 1, string: "a" }[
                type.scalar === "unknown" ? "string" : type.scalar
              ];
      return [name, type.list === true ? [one] : one];
    }),
  );

const check = (schema: GraphSchema, definition: Definition, value: unknown) =>
  definition.kind === "query"
    ? checkQuery(schema, value, definition.targets)
    : checkMutation(schema, value, definition.targets);

/** Runs a checked definition in a transaction rolled back (a query that locks needs one). */
const runOn = async (executor: GraphExecutor, checked: ReturnType<typeof check>) => {
  const params = paramsOf(checked.params);
  const run: Effect.Effect<unknown, unknown> =
    checked.kind === "query"
      ? runQuery(executor, checked, params)
      : runMutation(executor, checked, params);
  const exit = await Effect.runPromiseExit(
    executor.transaction(Effect.flatMap(run, (result) => Effect.fail(new Rollback({ result })))),
  );
  const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  return Option.isSome(error) && error.value instanceof Rollback
    ? { result: error.value.result }
    : { failure: Exit.isFailure(exit) ? String(exit.cause).split("\n")[0] : "no rollback" };
};

/** Results compared as JSON: a wide integer travels as text, a bigint as its digits. */
const comparable = (value: unknown): string =>
  JSON.stringify(
    JSON.parse(
      JSON.stringify(value, (_, item: unknown) => (typeof item === "bigint" ? String(item) : item)),
      (_, item: unknown) =>
        typeof item === "string" && /^-?\d+$/.test(item) ? Number(item) : item,
    ),
  );

// PostgreSQL's sequences do not go back with a rollback: each mutation starts them after the rows
// there are, as SQLite does.
const resetSequences = `DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT table_name, column_name FROM information_schema.columns
    WHERE is_identity = 'YES' AND table_schema = 'public' LOOP
    EXECUTE format(
      'SELECT setval(pg_get_serial_sequence(%L, %L), COALESCE((SELECT max(%I) FROM %I), 0) + 1, false)',
      r.table_name, r.column_name, r.column_name, r.table_name);
  END LOOP;
END $$`;

/** Both refused by the data the same way (a foreign key): the definition is not at fault. */
const bothRefusedByData = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && /constraint/i.test(a) && /constraint/i.test(b);

test("the definitions are read from the type tests, the README and the reference", () => {
  assert.ok(typeTests.length > 30, `${typeTests.length} definitions in types.check.ts`);
  assert.ok(readme.length > 10, `${readme.length} definitions in the README and the reference`);
});

test("the checker accepts what the types accept, and refuses what they refuse", () => {
  const disagreements: string[] = [];
  for (const definition of all) {
    const refusals = definition.values.map(
      (value) => check(sqliteSchemas[definition.schema], definition, value).issues,
    );
    if (definition.refused && refusals.every((issues) => issues.length === 0)) {
      disagreements.push(`${definition.where}: refused by the types, accepted by the checker`);
    }
    if (!definition.refused) {
      for (const issues of refusals.filter((list) => list.length > 0)) {
        disagreements.push(
          `${definition.where}: ${issues.map((issue) => issue.message).join("; ")}`,
        );
      }
    }
  }
  assert.deepEqual(disagreements, []);
});

test(
  "every accepted definition runs on SQLite and PostgreSQL, with the same result",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      // The catalog's tables share no name with the main schema's: one database holds both.
      await client.query(postgresqlSql + seedSql + catalogSql.postgresql);
      const connection = new DatabaseSync(":memory:");
      connection.exec(sqliteSql + seedSql + catalogSql.sqlite);
      const sqlite = sqliteExecutor(connection);
      const postgresql = postgresqlExecutor(client);
      const postgresqlSchemas: Readonly<Record<SchemaName, GraphSchema>> = {
        catalog: graphOf("postgresql", catalogSql.postgresql),
        main: graphOf("postgresql", postgresqlSql),
      };
      const failures: string[] = [];
      let ran = 0;
      for (const definition of all.filter((item) => !item.refused)) {
        for (const value of definition.values) {
          const onSqlite = check(sqliteSchemas[definition.schema], definition, value);
          const onPostgresql = check(postgresqlSchemas[definition.schema], definition, value);
          if (onSqlite.issues.length > 0) {
            continue; // Reported by the test above.
          }
          if (onPostgresql.issues.length > 0) {
            failures.push(
              `${definition.where}: refused on PostgreSQL: ${onPostgresql.issues.map((issue) => issue.message).join("; ")}`,
            );
            continue;
          }
          ran += 1;
          await client.query(resetSequences);
          const a = await runOn(sqlite, onSqlite);
          const b = await runOn(postgresql, onPostgresql);
          if (bothRefusedByData(a.failure, b.failure)) {
            continue;
          }
          if ("failure" in a || "failure" in b) {
            failures.push(`${definition.where}: ${a.failure ?? "ok"} | ${b.failure ?? "ok"}`);
          } else if (comparable(a.result) !== comparable(b.result)) {
            failures.push(
              `${definition.where}: SQLite ${comparable(a.result)} ≠ PostgreSQL ${comparable(b.result)}`,
            );
          }
        }
      }
      assert.deepEqual(failures, []);
      assert.ok(ran > 40, `${ran} definitions ran on both databases`);
    }),
);
