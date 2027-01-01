import type {
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { IndexType } from "../codecs/create-table/types.ts";
import { charsetRules, mysqlCharsets } from "./charsets.ts";
import type { CharsetRules, CharsetTable } from "./charsets.ts";
import { mysqlAddedNames, mysqlDerivedNames } from "./constraint-names.ts";
import type { AddedNames, DerivedNames } from "./constraint-names.ts";
import { renamedConstraintName } from "./rename.ts";
import type { RenameRule } from "./rename.ts";

/*
 * The model profile of ADR 0012 Decision 4: the data and rules that `mysqlModel(profile)`
 * parameterizes. Each field's default is MySQL's; a derived target replaces only what differs.
 */

/**
 * Which constraint names must be unique together. `names` gives the names a table's constraints
 * claim; `scope` the key of the name space a table's names belong to, so names of tables with
 * equal keys are compared; `within` how a duplicate-name message describes that space.
 */
export interface ConstraintNameScope {
  readonly names: (table: DatabaseTable) => readonly string[];
  readonly scope: (identity: TableIdentity) => string;
  readonly within: string;
}

/** A key part's model term that names a column: `{ column, length?, order? }`. */
export interface ColumnTerm {
  readonly column: string;
  readonly length?: SchemaValue;
  readonly order?: SchemaValue;
}

/**
 * Whether a column key part can serve a foreign key: a key covers a foreign key's columns when
 * its leading usable parts start with them (ADR 0010 fact 5).
 */
export type UsableKeyPart = (term: ColumnTerm) => boolean;

/**
 * The index type the server gives an index declared without one, other than `BTREE`, or
 * `undefined` (ADR 0021 Decision 2, server-chosen HASH). `column` gives a column of the index's
 * table by key, with its charset pair completed where the caller knows it.
 */
export type ImpliedIndexType = (
  index: DatabaseIndex,
  column: (key: string) => DatabaseColumn | undefined,
) => IndexType | undefined;

/**
 * What a column-level `CHECK` is on the server: a `constraint` of the table, which redefining
 * the column keeps and a constraint drop removes (MySQL), or an `attribute` of its column,
 * which only redefining or dropping the column removes.
 */
export type ColumnCheckForm = "attribute" | "constraint";

/**
 * Which tables `DROP TABLE a, b` may drop together with their foreign keys' parents: in `any`
 * order (MySQL), or only with each referencing table listed before (`childrenFirst`).
 */
export type DropListOrder = "any" | "childrenFirst";

/** Whether one `ALTER TABLE` can drop a foreign key and add another of its name. */
export type ForeignKeyReplacement = "accepted" | "refused";

/** The fields of `mysqlModel(profile)`; each is optional and defaults to MySQL's. */
export interface ModelProfile {
  /** The names of the unnamed `CHECK`s and foreign keys that `ALTER TABLE` adds. */
  readonly addedNames: AddedNames;
  /** The supported charsets, their collations and default collations. */
  readonly charsets: CharsetTable;
  /** What a column-level `CHECK` is on the server. */
  readonly columnChecks: ColumnCheckForm;
  /** The constraint names that must be unique together, and where. */
  readonly constraintNameScope: ConstraintNameScope;
  /** The names of the `CHECK`s and foreign keys of a table that declare none. */
  readonly derivedNames: DerivedNames;
  /** The order `DROP TABLE` requires of a list holding a parent and its child. */
  readonly dropListOrder: DropListOrder;
  /** Whether one statement can drop and add a foreign key of one name. */
  readonly foreignKeyReplacement: ForeignKeyReplacement;
  /** The index type the server chooses for an index declared without `USING` (none on MySQL). */
  readonly impliedIndexType: ImpliedIndexType;
  /**
   * The index types besides `BTREE` that the server keeps, modelled as `mysql:using` (ADR 0021
   * Decision 2): none on MySQL.
   */
  readonly indexTypes: readonly IndexType[];
  /** The name a declared `CHECK` or foreign key has after `RENAME TABLE`. */
  readonly renameRule: RenameRule;
  /** The name of the subset in diagnostics that refuse an extension; absent means `MySQL`. */
  readonly subsetName?: string;
  /** Whether the model reads the data statements (ADR 0046 Decision 1); absent means yes. */
  readonly supportsDataStatements?: boolean;
  /**
   * Whether the model registers `DECLARE EXTERNAL TABLE` declarations as external tables. Internal
   * to the model profile, and distinct from the public `Dialect.supportsExternals` capability.
   */
  readonly supportsExternalTables?: boolean;
  /** Which key parts count when a key covers a foreign key. */
  readonly usableKeyPart: UsableKeyPart;
}

/** The model option of an index type other than `BTREE` (ADR 0021 Decision 2). */
export const usingOption = "mysql:using";

/** The `mysql:using` value of an index model, or `undefined`. */
export const indexTypeOf = (index: DatabaseIndex): string | undefined => {
  const options: unknown = index.options;
  const type =
    typeof options === "object" && options !== null && !Array.isArray(options)
      ? (options as Readonly<Record<string, unknown>>)[usingOption]
      : undefined;
  return type === undefined ? undefined : String(type);
};

/** The named `CHECK` and `FOREIGN KEY` constraints of a table, column checks included. */
const namedConstraints = (table: DatabaseTable): readonly string[] =>
  [...table.constraints, ...table.columns.flatMap((column) => column.constraints)].flatMap(
    (item) =>
      (item.kind === "Check" || item.kind === "ForeignKey") &&
      typeof item.properties["name"] === "string"
        ? [item.properties["name"]]
        : [],
  );

/** MySQL's scope: named `CHECK` and `FOREIGN KEY` constraints are unique per database. */
export const mysqlConstraintNameScope: ConstraintNameScope = Object.freeze({
  names: namedConstraints,
  scope: (identity: TableIdentity) => JSON.stringify([identity.schema ?? null]),
  within: "its database",
});

/** InnoDB uses neither a prefix nor a `DESC` column for a foreign key. */
export const mysqlUsableKeyPart: UsableKeyPart = (term) =>
  term.length === undefined && term.order === undefined;

/** MySQL's model profile, the default of `mysqlModel`. */
export const mysqlModelProfile: ModelProfile = Object.freeze({
  addedNames: mysqlAddedNames,
  charsets: mysqlCharsets,
  columnChecks: "constraint",
  constraintNameScope: mysqlConstraintNameScope,
  derivedNames: mysqlDerivedNames,
  dropListOrder: "any",
  foreignKeyReplacement: "refused",
  impliedIndexType: () => undefined,
  indexTypes: Object.freeze([]),
  renameRule: renamedConstraintName,
  supportsDataStatements: true,
  supportsExternalTables: true,
  usableKeyPart: mysqlUsableKeyPart,
});

/** A profile with its charset rules built once, as the model functions take it. */
export interface ModelRules {
  readonly addedNames: AddedNames;
  readonly charsets: CharsetRules;
  readonly columnChecks: ColumnCheckForm;
  readonly constraintNameScope: ConstraintNameScope;
  readonly derivedNames: DerivedNames;
  readonly dropListOrder: DropListOrder;
  readonly foreignKeyReplacement: ForeignKeyReplacement;
  readonly impliedIndexType: ImpliedIndexType;
  readonly indexTypes: readonly IndexType[];
  readonly renameRule: RenameRule;
  readonly subsetName: string;
  /** Whether the model reads the data statements. */
  readonly supportsDataStatements: boolean;
  /** Whether the model registers `DECLARE EXTERNAL TABLE` declarations as external tables. */
  readonly supportsExternalTables: boolean;
  readonly usableKeyPart: UsableKeyPart;
}

export const modelRules = (profile: ModelProfile): ModelRules => ({
  addedNames: profile.addedNames,
  charsets: charsetRules(profile.charsets),
  columnChecks: profile.columnChecks,
  constraintNameScope: profile.constraintNameScope,
  derivedNames: profile.derivedNames,
  dropListOrder: profile.dropListOrder,
  foreignKeyReplacement: profile.foreignKeyReplacement,
  impliedIndexType: profile.impliedIndexType,
  indexTypes: profile.indexTypes,
  renameRule: profile.renameRule,
  subsetName: profile.subsetName ?? "MySQL",
  supportsDataStatements: profile.supportsDataStatements ?? true,
  supportsExternalTables: profile.supportsExternalTables ?? true,
  usableKeyPart: profile.usableKeyPart,
});
