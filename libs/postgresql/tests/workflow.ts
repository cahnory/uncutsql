// Test consumers wire core and the dialect as the CLI does: models, decisions, logical procedures,
// lowering and encoding. Shared by the non-native and native migration tests.
import { existsSync, readFileSync } from "node:fs";

import { Effect } from "effect";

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
  dialect,
  encodeMigration,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const schemaDocument = document(schema, trivia);

/** The model of a schema document. */
export const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(schemaDocument.decode(withRoles(sql)), (items) => toDatabaseSchema(items)),
  );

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
 * A model from a case directory: `<side>.sql`, or `<side>.json` holding either a whole model or
 * `{ "sql": …, "merge": … }`, a document's model with a patch merged in (for values that no
 * PostgreSQL document can express).
 */
export const caseModel = (directory: URL, side: "after" | "before"): DatabaseSchema => {
  const sql = new URL(`${side}.sql`, directory);
  if (existsSync(sql)) {
    return modelOf(readFileSync(sql, "utf8"));
  }
  const json = JSON.parse(readFileSync(new URL(`${side}.json`, directory), "utf8")) as {
    readonly [key: string]: Json;
  };
  if (typeof json["sql"] !== "string") {
    return json as unknown as DatabaseSchema;
  }
  return merge(
    modelOf(json["sql"]) as unknown as Json,
    json["merge"] ?? {},
  ) as unknown as DatabaseSchema;
};

/** Resolutions keyed by object name, with `type_change_loss:` or `type_change_failure:` prefixes for retypes. */
export type Resolutions = { readonly [key: string]: MigrationDecision["resolution"] };

export const caseResolutions = (directory: URL): Resolutions | undefined => {
  const file = new URL("decisions.json", directory);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Resolutions) : undefined;
};

const decisionKey = (decision: MigrationDecision): string => {
  const [{ name, schema }, part] =
    "type" in decision
      ? [decision.type, decision.attribute]
      : "enum" in decision
        ? [decision.enum, decision.value]
        : [decision.table, decision.column];
  const key = [schema, name, ...(part === undefined ? [] : [part])].join(".");
  return "kind" in decision ? `${decision.kind}:${key}` : key;
};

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
      // The type questions (attributes, dropped attributes of held types) need the dialect's hooks.
      const typeChange = dialect.typeChange;
      const pending = yield* prepareMigrationDecisions(before, after, typeChange);
      const answer = (file: typeof pending) => ({
        ...file,
        decisions: file.decisions.map((decision) => ({
          ...decision,
          resolution: resolutions[decisionKey(decision)] ?? decision.resolution,
        })),
      });
      // Merge accepted renames before answering the enum value or type-change questions they reveal.
      const asked =
        pending.decisions.some((decision) => "enum" in decision || "type" in decision) ||
        Object.keys(resolutions).some((key) => key.startsWith("type_change_")) ||
        Object.values(resolutions).some((resolution) => resolution?.action === "rename")
          ? yield* mergeMigrationDecisions(pending, answer(pending), typeChange)
          : pending;
      const { diff } = yield* resolveMigrationDecisions(before, after, answer(asked), typeChange);
      return planDatabaseMigration(diff);
    }),
  );

/** The down migration of an up migration, or the reason core refuses one. */
export const downMigration = (up: DatabaseMigration): DatabaseMigration | string =>
  planDownMigration(up);

/** Lowers and encodes a migration. */
export const script = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
) => Effect.flatMap(lowerMigration(migration, before, after), encodeMigration);
