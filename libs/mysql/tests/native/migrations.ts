// Native migration cases of ADR 0010 Decision 8. Item 1: the CHECK, foreign-key and
// supporting-index names MySQL assigns equal `src/migration/names.ts`'s. Items 2 and 3 use the
// workflow helpers below, shared with `migration.test.ts`: models, decisions, logical
// procedures, lowering and encoding, wired as the CLI does.
import { existsSync, readFileSync } from "node:fs";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import {
  diffDatabases,
  mergeMigrationDecisions,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, MigrationDecision } from "@uncutsql/core";

import {
  encodeMigration,
  lowerMigration,
  MigrationPlanError,
  schema,
  toDatabaseSchema,
} from "../../src/index.ts";
import { typeChange } from "../../src/migration/type-change.ts";
import { constraintNames } from "../../src/model/constraint-names.ts";
import { supportIndexes } from "../../src/model/indexes.ts";
import { trivia } from "../../src/tokens.ts";
import { defaultDatabase } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";

const schemaDocument = document(schema, trivia);

/** The model of a schema document. */
export const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** `patch` merged into `value`: records by key, arrays by index, anything else replaced. */
const merge = (value: Json, patch: Json): Json => {
  if (Array.isArray(value) && Array.isArray(patch)) {
    return patch.map((item, index) => (index < value.length ? merge(value[index]!, item) : item));
  }
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof patch === "object" &&
    patch !== null &&
    !Array.isArray(patch)
  ) {
    const result: { [key: string]: Json } = { ...(value as { readonly [key: string]: Json }) };
    for (const [key, item] of Object.entries(patch)) {
      result[key] = key in result ? merge(result[key]!, item) : item;
    }
    return result;
  }
  return patch;
};

/**
 * A model from a case directory: `<side>.sql`, or `<side>.json` holding `{ "sql": …, "merge": … }`,
 * a document's model with a patch merged in, for values no MySQL document can express.
 */
export const caseModel = (directory: URL, side: "after" | "before"): DatabaseSchema => {
  const sql = new URL(`${side}.sql`, directory);
  if (existsSync(sql)) {
    return modelOf(readFileSync(sql, "utf8"));
  }
  const json = JSON.parse(readFileSync(new URL(`${side}.json`, directory), "utf8")) as {
    readonly merge?: Json;
    readonly sql: string;
  };
  return merge(modelOf(json.sql) as unknown as Json, json.merge ?? {}) as unknown as DatabaseSchema;
};

/** The resolutions of a case's `decisions.json`, keyed by `[database.]table[.column]`, and by
 * `…:loss` or `…:failure` for a type-change question. */
export type Resolutions = { readonly [key: string]: MigrationDecision["resolution"] };

export const caseResolutions = (
  directory: URL,
  name = "decisions.json",
): Resolutions | undefined => {
  const file = new URL(name, directory);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Resolutions) : undefined;
};

const decisionKey = (decision: MigrationDecision): string => {
  const [{ name, schema }, part] =
    "type" in decision
      ? [decision.type, decision.attribute]
      : "enum" in decision
        ? [decision.enum, decision.value]
        : [decision.table, decision.column];
  return [schema, name, part].filter((item) => item !== undefined).join(".");
};

const kindKey = (decision: MigrationDecision): string =>
  "kind" in decision
    ? `${decisionKey(decision)}:${decision.kind === "type_change_loss" ? "loss" : "failure"}`
    : "";

/** The decisions between two models with their resolutions, as a reviewer answers them. */
export const answeredDecisions = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolutions: Resolutions,
) =>
  Effect.gen(function* () {
    const pending = yield* prepareMigrationDecisions(before, after, typeChange);
    const answer = (document: typeof pending) => ({
      ...document,
      decisions: document.decisions.map((decision) => ({
        ...decision,
        resolution:
          resolutions[kindKey(decision)] ??
          resolutions[decisionKey(decision)] ??
          decision.resolution,
      })),
    });
    // A rename brings nested questions: a renamed table's columns, then their type changes.
    let supplied = answer(pending);
    const rounds = Object.entries(resolutions).some(
      ([key, resolution]) => key.includes(":") || resolution.action === "rename",
    )
      ? 2
      : 0;
    for (let round = 0; round < rounds; round += 1) {
      supplied = answer(yield* mergeMigrationDecisions(pending, supplied, typeChange));
    }
    return supplied;
  });

/**
 * The up migration between two models, as the CLI plans it: removals need resolutions, and
 * without any the plain diff is used (for corpus migrations, which never ask).
 */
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
      const supplied = yield* answeredDecisions(before, after, resolutions);
      const { diff } = yield* resolveMigrationDecisions(before, after, supplied, typeChange);
      return planDatabaseMigration(diff);
    }),
  );

/** The script of the up migration between two models. */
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

/**
 * The script of the down migration of the up migration between two models, or `undefined` when
 * there is none: core refuses to reverse it (a removal or a type change), or lowering refuses it
 * with `MigrationPlanError`.
 */
export const downScript = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  resolutions?: Resolutions,
): string | undefined => {
  const down = planDownMigration(upMigration(before, after, resolutions));
  if (typeof down === "string") {
    return undefined;
  }
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(lowerMigration(down, after, before), encodeMigration)),
  );
  if (Result.isSuccess(result)) {
    return result.success;
  }
  if (result.failure instanceof MigrationPlanError) {
    return undefined;
  }
  throw result.failure;
};

/** The statements of a script, without its comment lines. */
export const scriptStatements = (text: string): readonly string[] =>
  text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("--"))
    .map((line) => line.slice(0, -1));

/**
 * Schemas beyond the fixtures that exercise the naming rules: unnamed checks among named ones,
 * column and table checks, constraint names over index names, `_2` suffixes, and foreign keys
 * that a primary key or a model index covers or that a prefix or DESC column does not.
 */
export const namingCases: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: "checks are numbered per table in model order",
    sql: `CREATE TABLE ck (a INT CHECK (a > 0), b INT CONSTRAINT named CHECK (b > 0) CHECK (b < 9),
        CHECK (a < b), CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7));
      CREATE TABLE ck2 (a INT, CHECK (a > 0))`,
  },
  {
    name: "supporting indexes take the constraint, index or column name, with suffixes",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE (k), UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, e INT, f INT, INDEX a (b), INDEX ix (c DESC, a),
        INDEX e (f),
        CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
        FOREIGN KEY (b) REFERENCES p (id),
        FOREIGN KEY (c) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k),
        FOREIGN KEY ie (e) REFERENCES p (id),
        FOREIGN KEY (f) REFERENCES p (id));
      CREATE TABLE g (a INT, b INT, INDEX a (b), FOREIGN KEY (a) REFERENCES p (id))`,
  },
  {
    name: "primary keys and prefix indexes",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, s VARCHAR(20), UNIQUE (s));
      CREATE TABLE c (id INT, s VARCHAR(20), t VARCHAR(20), PRIMARY KEY (id, s), INDEX t (t(4)),
        FOREIGN KEY (id) REFERENCES p (id), FOREIGN KEY (s) REFERENCES p (s),
        FOREIGN KEY (t) REFERENCES p (s))`,
  },
  // The DIA-10-14 divergences, resolved by ADR 0010 fact 5.
  {
    name: "a later foreign key on the same columns covers an earlier one (fa + ib on (a))",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, CONSTRAINT fa FOREIGN KEY ia (a) REFERENCES p (id),
        FOREIGN KEY ib (a) REFERENCES p (id));
      CREATE TABLE r (a INT, FOREIGN KEY ib (a) REFERENCES p (id),
        CONSTRAINT fr FOREIGN KEY ia (a) REFERENCES p (id))`,
  },
  {
    name: "a longer foreign key covers a shorter one, in either order",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (d INT, e INT, FOREIGN KEY (d) REFERENCES p (id),
        FOREIGN KEY (d, e) REFERENCES p (id, k));
      CREATE TABLE r (d INT, e INT, FOREIGN KEY (d, e) REFERENCES p (id, k),
        FOREIGN KEY (d) REFERENCES p (id))`,
  },
  {
    name: "a CREATE INDEX covers a foreign key",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (a, b)`,
  },
  {
    name: "foreign-key keys take part in naming UNIQUE keys, in either order",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a));
      CREATE TABLE r (a INT, b INT, UNIQUE (a), FOREIGN KEY (a, b) REFERENCES p (id, k));
      CREATE TABLE s (d INT, e INT, b INT, FOREIGN KEY (d) REFERENCES p (id), KEY d (b),
        FOREIGN KEY (d, e) REFERENCES p (id, k))`,
  },
];

/**
 * Schemas `toDatabaseSchema` rejects for a foreign key's index name, with the diagnostic and the
 * server error each gives. The form-dependent one builds, with names other than `supportIndexes`.
 */
export const refusalCases: readonly {
  readonly code: string;
  readonly equivalent?: string;
  readonly error?: string;
  readonly sql: string;
}[] = [
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, KEY a (b), CONSTRAINT a FOREIGN KEY (a) REFERENCES p (id))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id), KEY a (b))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, FOREIGN KEY (a, b) REFERENCES p (id, k), UNIQUE (a),
        KEY a_2 (c))`,
  },
  {
    code: "DuplicateIndex",
    error: "ER_DUP_KEYNAME",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, b INT, FOREIGN KEY (a) REFERENCES p (id));
      CREATE INDEX a ON c (b)`,
  },
  {
    code: "ReservedIndexName",
    error: "ER_WRONG_NAME_FOR_INDEX",
    sql: `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (a INT, FOREIGN KEY \`primary\` (a) REFERENCES p (id))`,
  },
  {
    code: "FormDependentIndexName",
    // The same model, with the index declared inside CREATE TABLE.
    equivalent: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, KEY x (a, b, d),
        FOREIGN KEY (a, b) REFERENCES p (id, k), FOREIGN KEY (a, c) REFERENCES p (id, k))`,
    sql: `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk2 (id, k));
      CREATE TABLE c (a INT, b INT, c INT, d INT, FOREIGN KEY (a, b) REFERENCES p (id, k),
        FOREIGN KEY (a, c) REFERENCES p (id, k));
      CREATE INDEX x ON c (a, b, d)`,
  },
];

/** `[database, table, kind, name]` of every CHECK, foreign key and supporting index, as JSON. */
export const derivedNames = (model: DatabaseSchema): readonly string[] =>
  model.tables
    .flatMap((table) => {
      const database = table.identity.schema ?? defaultDatabase;
      return [
        ...constraintNames(table).map((item) => [database, table.name, item.kind, item.name]),
        ...supportIndexes(table).map((index) => [database, table.name, "Index", index.name]),
      ];
    })
    .map((item) => JSON.stringify(item))
    .toSorted();

/**
 * The same for a catalog: the CHECK and FOREIGN KEY constraints, and every index but PRIMARY
 * that the model does not declare.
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
