// Native migration helpers of ADR 0012 slice 7, modeled on `libs/mysql/tests/native/migrations.ts`:
// models, the up migration as the CLI plans it, lowering and encoding through `@uncutsql/mariadb`,
// and the derived names a model predicts against the names a catalog holds.
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import {
  diffDatabases,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, MigrationDecision } from "@uncutsql/core";
import { constraintNames, supportIndexes } from "@uncutsql/mysql";

import {
  encodeMigration,
  lowerMigration,
  schema,
  toDatabaseSchema,
  trivia,
} from "../../src/index.ts";
import { mariadbDerivedNames } from "../../src/model.ts";
import { mariadbUsableKeyPart } from "../../src/model.ts";
import { defaultDatabase } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";

const schemaDocument = document(schema, trivia);

/** The MariaDB model of a schema document. */
export const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

/** Resolutions keyed by `[database.]table[.column]`. */
export type Resolutions = { readonly [key: string]: MigrationDecision["resolution"] };

const decisionKey = (decision: MigrationDecision): string => {
  const [{ name, schema }, part] =
    "type" in decision
      ? [decision.type, decision.attribute]
      : "enum" in decision
        ? [decision.enum, decision.value]
        : [decision.table, decision.column];
  return [schema, name, part].filter((item) => item !== undefined).join(".");
};

/** The up migration between two models: the plain diff, or the diff under `resolutions`. */
export const upMigration = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolutions?: Resolutions,
): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      if (resolutions === undefined) {
        return planDatabaseMigration(yield* diffDatabases(before, after));
      }
      const pending = yield* prepareMigrationDecisions(before, after);
      const supplied = {
        ...pending,
        decisions: pending.decisions.map((decision) => ({
          ...decision,
          resolution: resolutions[decisionKey(decision)] ?? decision.resolution,
        })),
      };
      const { diff } = yield* resolveMigrationDecisions(before, after, supplied);
      return planDatabaseMigration(diff);
    }),
  );

/** The MariaDB script of the up migration between two models. */
export const migrationScript = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolutions?: Resolutions,
): string =>
  Effect.runSync(
    Effect.flatMap(
      lowerMigration(upMigration(before, after, resolutions), before, after),
      encodeMigration,
    ),
  );

/** The statements of a script, without its comment lines and final `;`. */
export const scriptStatements = (text: string): readonly string[] =>
  text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("--"))
    .map((line) => line.slice(0, -1));

/**
 * Schemas beyond the fixtures for MariaDB's naming rules: column checks named after their
 * column, `CONSTRAINT_<n>` around declared numbers, foreign keys named by their `index_name` or
 * numbered among the others, and `DESC` key parts that cover a foreign key.
 */
export const namingCases: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: "column checks take their column's name, table checks the lowest free CONSTRAINT_<n>",
    sql: `CREATE TABLE ck (a INT CHECK (a > 0), b INT CHECK (b > 0), CHECK (a < b),
        CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7));
      CREATE TABLE ck2 (a INT, CONSTRAINT CONSTRAINT_1 CHECK (a > 0), CHECK (a < 9),
        CONSTRAINT CONSTRAINT_3 CHECK (a <> 5), CHECK (a <> 7))`,
  },
  {
    name: "foreign keys take their name, else their index name, else a number",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, e INT, INDEX ix (c DESC, a),
        CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
        FOREIGN KEY (b) REFERENCES p (id),
        FOREIGN KEY (c) REFERENCES p (id),
        FOREIGN KEY ie (e) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k));
      CREATE TABLE g (a INT, b INT, INDEX a (b), FOREIGN KEY (a) REFERENCES p (id),
        CONSTRAINT \`2\` FOREIGN KEY (b) REFERENCES p (id))`,
  },
];

/** `[database, table, kind, name]` of every CHECK, foreign key and supporting index, as JSON. */
export const derivedNames = (model: DatabaseSchema): readonly string[] =>
  model.tables
    .flatMap((table) => {
      const database = table.identity.schema ?? defaultDatabase;
      return [
        ...constraintNames(table, mariadbDerivedNames).map((item) => [
          database,
          table.name,
          item.kind,
          item.name,
        ]),
        ...supportIndexes(table, mariadbUsableKeyPart).map((index) => [
          database,
          table.name,
          "Index",
          index.name,
        ]),
      ];
    })
    .map((item) => JSON.stringify(item))
    .toSorted();

/**
 * The same for a catalog: the CHECK and FOREIGN KEY constraints, and every index but PRIMARY
 * that the model does not declare. (The subset refuses `JSON`, so no implicit `json_valid` check
 * appears.)
 */
export const catalogNames = (
  catalog: CatalogSnapshot,
  model: DatabaseSchema,
): readonly string[] => {
  const declared = new Set(
    model.tables.flatMap((table) =>
      (table.indexes ?? []).map((index) =>
        JSON.stringify([table.identity.schema ?? defaultDatabase, table.name, index.name]),
      ),
    ),
  );
  const kinds: Readonly<Record<string, string>> = { CHECK: "Check", "FOREIGN KEY": "ForeignKey" };
  const constraints = catalog.tableConstraints.flatMap((row) => {
    const kind = kinds[String(row["type"])];
    return kind === undefined ? [] : [[row["schema"], row["table"], kind, row["name"]]];
  });
  const indexes = catalog.statistics
    .filter(
      (row) =>
        row["name"] !== "PRIMARY" &&
        !declared.has(JSON.stringify([row["schema"], row["table"], row["name"]])),
    )
    .map((row) => [row["schema"], row["table"], "Index", row["name"]]);
  return [...new Set([...constraints, ...indexes].map((item) => JSON.stringify(item)))].toSorted();
};

/**
 * A catalog snapshot without the `LEVEL` of its checks. Lowering writes every `CHECK` as a named
 * table constraint (a column check takes no `CONSTRAINT name`, P12), so a migrated column check
 * has `LEVEL = Table` where the schema document gives `Column`; name, clause and enforcement are
 * the same.
 */
export const withoutCheckLevels = (catalog: CatalogSnapshot): CatalogSnapshot => ({
  ...catalog,
  checkConstraints: catalog.checkConstraints.map(({ level: _level, ...row }) => row),
});
