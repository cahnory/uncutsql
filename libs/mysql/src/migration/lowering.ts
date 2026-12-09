import type { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import type { ModelProfile } from "../model/profile.ts";
import { canonicalSchemaOf } from "./canonical.ts";
import type { CharsetDefaults } from "./canonical.ts";
import { encodeMigrationOf } from "./encode.ts";
import { lowerMigrationOf } from "./lower.ts";
import type { MigrationPlan, MigrationPlanError } from "./plan.ts";
import { loweringRules, mysqlLoweringProfile } from "./profile.ts";
import type { LoweringProfile } from "./profile.ts";

/** The functions of a lowering profile (ADR 0012 Decision 4). */
export interface MysqlLowering {
  /** The canonical form of a model, with the profile's names, key-part rule and charsets. */
  readonly canonicalDatabaseSchema: (
    model: DatabaseSchema,
    defaults: CharsetDefaults,
  ) => Effect.Effect<DatabaseSchema, EncodeError>;
  /** Writes a plan as a script that starts with the profile's header. */
  readonly encodeMigration: (plan: MigrationPlan) => Effect.Effect<string, EncodeError>;
  /** Lowers a migration under the profile and its model profile. */
  readonly lowerMigration: (
    migration: DatabaseMigration,
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.Effect<MigrationPlan, EncodeError | MigrationPlanError | SchemaDiffError>;
}

/** `mysqlLowering`'s argument: lowering fields, with `model` itself partial. */
export type MysqlLoweringOverrides = Partial<Omit<LoweringProfile, "model">> & {
  readonly model?: Partial<ModelProfile>;
};

/**
 * The lowering of a profile: each field given replaces MySQL's (`mysqlLoweringProfile`), and
 * `model`'s fields replace those of MySQL's model profile. The exported `lowerMigration`,
 * `encodeMigration` and `canonicalDatabaseSchema` are `mysqlLowering()`'s. Instances share no
 * state.
 */
export const mysqlLowering = (profile: MysqlLoweringOverrides = {}): MysqlLowering => {
  const rules = loweringRules({
    ...mysqlLoweringProfile,
    ...profile,
    model: { ...mysqlLoweringProfile.model, ...profile.model },
  });
  return {
    canonicalDatabaseSchema: (model, defaults) => canonicalSchemaOf(rules, model, defaults),
    encodeMigration: (plan) => encodeMigrationOf(rules, plan),
    lowerMigration: (migration, before, after) => lowerMigrationOf(rules, migration, before, after),
  };
};
