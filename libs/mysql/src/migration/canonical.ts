import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { commentObjects, enumObjects, SchemaDiffError, virtualTableObjects } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { charsetTypes } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
import {
  checkExternalDeclarationAliases,
  checkExternalNamespaceCases,
  checkExternalReferenceCases,
  externalDeclarations,
} from "../database.ts";
import { inheritCharset } from "../model/charsets.ts";
import type { CharsetPair, CharsetRules } from "../model/charsets.ts";
import { constraintNames } from "../model/constraint-names.ts";
import { checkExternalShape } from "../model/externals.ts";
import { charsetOption, charsetOptions, collationOption } from "../model/identity.ts";
import { supportIndexes } from "../model/indexes.ts";
import { checkNamespaceShape } from "../model/namespaces.ts";
import { indexTypeOf, usingOption } from "../model/profile.ts";
import { virtualTablesUnsupported } from "../model/virtual-tables.ts";
import { primaryKeyName } from "./names.ts";
import { mysqlLoweringRules } from "./profile.ts";
import type { LoweringRules } from "./profile.ts";

/*
 * The physical constraint set and the canonical model of ADR 0010 (Decision 1, "Physical
 * constraint set", and Decision 7, "Live introspection", item 1).
 */

type Properties = { [key: string]: SchemaValue };

/** Sorts unqualified relations (the connection's database) first, then by database and name. */
const byIdentity = (left: TableIdentity, right: TableIdentity): number =>
  (left.schema === undefined ? 0 : 1) - (right.schema === undefined ? 0 : 1) ||
  compareCodePoints(left.schema ?? "", right.schema ?? "") ||
  compareCodePoints(left.name, right.name);

const byName = <T extends { readonly name: string }>(left: T, right: T): number =>
  compareCodePoints(left.name, right.name);

// ---------------------------------------------------------------------------
// Physical constraint set.

/** The physical constraints and indexes of a table, with resolved names. */
export interface PhysicalTable {
  /** `PrimaryKey` (named `PRIMARY`), `ForeignKey` and `Check`, sorted by name. */
  readonly constraints: readonly Constraint[];
  /** The model indexes and the supporting indexes, sorted by name. */
  readonly indexes: readonly DatabaseIndex[];
}

/**
 * The physical set of a table under MySQL's profile: its primary key as `PRIMARY`, its `CHECK`s
 * (column checks included) and foreign keys with their declared or positional names, and
 * `indexes ∪ supportIndexes`. A foreign key's absent referential actions are `NO ACTION`, and its
 * `index` name is dropped: the supporting index carries it.
 */
export const physicalTable = (table: DatabaseTable): PhysicalTable =>
  physicalTableOf(mysqlLoweringRules, table);

/**
 * `physicalTable` under a lowering profile's derived names, omitted action and key-part rule. A
 * foreign key's absent referential actions are the profile's `omittedAction`.
 */
export const physicalTableOf = (rules: LoweringRules, table: DatabaseTable): PhysicalTable => {
  const constraints: Constraint[] = table.constraints
    .filter((item) => item.kind === "PrimaryKey")
    .map((item) => ({
      kind: "PrimaryKey",
      properties: { ...item.properties, name: primaryKeyName },
    }));
  for (const { constraint, kind, name } of constraintNames(table, rules.derivedNames)) {
    if (kind === "Check") {
      constraints.push({
        kind,
        properties: { expression: constraint.properties["expression"]!, name },
      });
    } else {
      const { index: _index, name: _name, ...properties } = constraint.properties;
      constraints.push({
        kind,
        properties: {
          ...properties,
          name,
          onDelete: properties["onDelete"] ?? rules.omittedAction,
          onUpdate: properties["onUpdate"] ?? rules.omittedAction,
        },
      });
    }
  }
  return {
    constraints: constraints.toSorted((left, right) =>
      compareCodePoints(String(left.properties["name"]), String(right.properties["name"])),
    ),
    indexes: [
      ...(table.indexes ?? []),
      ...supportIndexes(table, rules.model.usableKeyPart),
    ].toSorted(byName),
  };
};

// ---------------------------------------------------------------------------
// Canonical model.

/** The server's charset defaults that complete a model's charset resolution. */
export interface CharsetDefaults {
  /** The connection database's defaults: an unqualified table declared without options. */
  readonly connection: CharsetPair;
  /** `@@character_set_server` and `@@collation_server`: a database declared without options. */
  readonly server: CharsetPair;
}

/** The canonical pair of a model's options under a charset table, or `undefined`. */
const pairUnder = (charsets: CharsetRules, options: unknown): CharsetPair | undefined => {
  if (!isRecord(options)) {
    return undefined;
  }
  const charset = options[charsetOption];
  const collation = options[collationOption];
  return charsets.isCanonicalPair(charset, collation)
    ? { charset: charset as string, collation: collation as string }
    : undefined;
};

/** A default's form: `{ literal: null }`, `{ now: fsp }` or `{ expression: null }`. */
const defaultForm = (properties: Readonly<Properties>): Properties =>
  properties["now"] !== undefined
    ? { now: properties["now"] }
    : properties["literal"] !== undefined
      ? { literal: null }
      : { expression: null };

/** Whether a `Default` constraint is the literal `NULL`, which the server stores as no default. */
const isNullDefault = (properties: Readonly<Properties>): boolean => {
  const literal = properties["literal"];
  return isRecord(literal) && literal["_tag"] === "NullLiteral";
};

const canonicalColumn = (
  column: DatabaseColumn,
  pair: CharsetPair,
  keyColumns: ReadonlySet<string>,
): DatabaseColumn => {
  const find = (kind: string) => column.constraints.find((item) => item.kind === kind);
  const generated = find("Generated");
  const notNull = find("NotNull") !== undefined || keyColumns.has(column.key);
  const declared = find("Default");
  const fallback =
    declared !== undefined && isNullDefault(declared.properties) ? undefined : declared;
  const onUpdate = find("OnUpdate");
  const constraints: Constraint[] = [
    ...(generated === undefined
      ? []
      : [
          {
            kind: "Generated",
            properties: { storage: generated.properties["storage"]! },
          },
        ]),
    ...(notNull ? [{ kind: "NotNull", properties: {} }] : []),
    ...(fallback === undefined
      ? []
      : [{ kind: "Default", properties: defaultForm(fallback.properties) }]),
    ...(onUpdate === undefined
      ? []
      : [
          {
            kind: "OnUpdate",
            properties: { now: onUpdate.properties["now"]! },
          },
        ]),
    ...(find("AutoIncrement") === undefined ? [] : [{ kind: "AutoIncrement", properties: {} }]),
  ];
  const dataType = column.dataType;
  return {
    constraints,
    dataType:
      isRecord(dataType) && typeof dataType["name"] === "string"
        ? (inheritCharset(
            dataType as { readonly name: string },
            charsetTypes.has(dataType["name"] as TypeNameKey),
            pair,
          ) as SchemaValue)
        : dataType,
    key: column.key,
    name: column.name,
  };
};

/** An index with each expression term reduced to `{ expression: null }` and its order. */
const canonicalIndex = (index: DatabaseIndex): DatabaseIndex => ({
  ...index,
  terms: index.terms.map((term) =>
    isRecord(term) && term["expression"] !== undefined
      ? {
          expression: null,
          ...(term["order"] === undefined ? {} : { order: term["order"] }),
        }
      : term,
  ),
});

const canonicalTable = (
  rules: LoweringRules,
  table: DatabaseTable,
  pair: CharsetPair,
): DatabaseTable => {
  const physical = physicalTableOf(rules, table);
  const keyColumns = new Set(
    table.constraints
      .filter((item) => item.kind === "PrimaryKey")
      .flatMap((item) =>
        Array.isArray(item.properties["parts"])
          ? item.properties["parts"].flatMap((part) =>
              isRecord(part) && typeof part["column"] === "string" ? [part["column"]] : [],
            )
          : [],
      ),
  );
  const columns = table.columns.map((column) => canonicalColumn(column, pair, keyColumns));
  const byKey = new Map(columns.map((column) => [column.key, column]));
  // ADR 0021 Decision 2: the type the server chooses for an index declared without one.
  const indexes = physical.indexes.map((index) => {
    const implied =
      indexTypeOf(index) === undefined
        ? rules.model.impliedIndexType(index, (key) => byKey.get(key))
        : undefined;
    return canonicalIndex(
      implied === undefined
        ? index
        : { ...index, options: { ...index.options, [usingOption]: implied } },
    );
  });
  return {
    columns,
    constraints: physical.constraints.map((item) =>
      item.kind === "Check"
        ? { kind: "Check", properties: { name: item.properties["name"]! } }
        : item,
    ),
    identity: table.identity,
    ...(indexes.length ? { indexes } : {}),
    name: table.name,
    options: charsetOptions(pair),
  };
};

const canonicalView = (view: DatabaseView): DatabaseView => ({
  identity: view.identity,
  name: view.name,
  ...(view.options !== undefined && Object.keys(view.options).length
    ? { options: view.options }
    : {}),
  query: null,
});

/**
 * The canonical form of a MySQL model (a result of `toDatabaseSchema`), which keeps only the
 * facts the catalog states unambiguously, for comparison with a live database:
 *
 * - charsets completed: a database without options takes `defaults.server`, an unqualified table
 *   without options `defaults.connection`, a qualified one its database's pair, and every charset
 *   column without its own pair its table's;
 * - namespaces sorted by name; tables sorted by database (unqualified first) and name, columns
 *   in order;
 * - per column, in model order: `Generated` (storage only), `NotNull` (explicit or implied by the
 *   primary key), `Default` (`{ literal: null }`, `{ now }` or `{ expression: null }`),
 *   `OnUpdate` and `AutoIncrement`; column checks move to the table. An explicit `DEFAULT NULL`
 *   has no `Default`: the server stores it as no default (`COLUMN_DEFAULT` NULL, empty `EXTRA`);
 *   `NOT NULL DEFAULT NULL` is rejected by the server, so it never exists live;
 * - the physical constraint set of `physicalTable`, with each `Check` reduced to its name;
 * - `indexes ∪ supportIndexes` sorted by name, with expression terms `{ expression: null }`,
 *   their `mysql:using` kept and, under a profile with `impliedIndexType`, the type the server
 *   chooses added to an index declared without one;
 * - views reduced to their identity, name and non-empty `options` (ADR 0021 Decision 5), with
 *   `query: null`.
 *
 * Canonical models are for comparison only: `fromDatabaseSchema` refuses their reduced checks,
 * defaults, expression terms, named primary keys and views. A model with enum types, managed or
 * external, fails with an `EncodeError` (`UnsupportedEnum`), as does one with comments
 * (`UnsupportedComment`).
 *
 * External tables (MYF-03 S3) are validated — as `fromDatabaseSchema` validates them — before
 * they are omitted from the canonical result, and a closed profile refuses them by name, as its
 * model refuses their declarations. No managed processing applies to them: no charset completion,
 * no physical constraint set, no key parts.
 */
export const canonicalDatabaseSchema = (
  model: DatabaseSchema,
  defaults: CharsetDefaults,
): Effect.Effect<DatabaseSchema, EncodeError> =>
  canonicalSchemaOf(mysqlLoweringRules, model, defaults);

/** `canonicalDatabaseSchema` under a lowering profile's names and charset table. */
export const canonicalSchemaOf = (
  rules: LoweringRules,
  model: DatabaseSchema,
  defaults: CharsetDefaults,
): Effect.Effect<DatabaseSchema, EncodeError> =>
  Effect.gen(function* () {
    const virtualTables = virtualTableObjects(model);
    if (virtualTables.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: virtualTablesUnsupported(virtualTables, rules.model.subsetName),
        }),
      );
    }
    // The defensive shape gate runs before every core traversal below, so no traversal can
    // defect on a JSON-restored model's externals (MYF-03 S3 review).
    yield* checkExternalShape(model);
    // The managed-namespace shape guard runs before every managed collector below — the comment
    // traversal first — so a JSON-restored namespace entry fails as an EncodeError, never a
    // defect or the generic catch-defect (MYF-03 S3 review turn 10).
    yield* checkNamespaceShape(model);
    // The standing prework, inside the Effect error path: nothing here throws at call time, and
    // the catchDefect below turns any residual defect into an EncodeError.
    const enums = enumObjects(model);
    if (enums.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: enums
            .map(
              (item) =>
                `UnsupportedEnum: ${item.label} cannot be written: the ${rules.model.subsetName} subset has no enum types yet`,
            )
            .join("; "),
        }),
      );
    }
    const comments = commentObjects([model]);
    if (comments.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: comments
            .map(
              (item) =>
                `UnsupportedComment: ${item.label}: comments are not supported in ${rules.model.subsetName} yet`,
            )
            .join("; "),
        }),
      );
    }
    // MYF-03 S3 review: the shared external-validation gateway — unsupported external objects
    // refused by name, the declarations strictly validated, core's diagnostics over an
    // external-only model, and the encode/reparse/walk/comparison proof — before the externals
    // are omitted from the canonical result. A closed profile refuses them by name here, as its
    // model refuses their declarations. No managed processing applies to them: no charset
    // completion, no physical constraint set, no key parts. Core diagnostics arrive as
    // `SchemaDiffError`; the canonical channel is `EncodeError`, so the message carries over.
    const declarations = yield* externalDeclarations(rules.model, model).pipe(
      Effect.mapError((error) =>
        error instanceof SchemaDiffError ? new EncodeError({ message: error.message }) : error,
      ),
    );
    if (declarations.length && !rules.model.supportsExternalTables) {
      return yield* Effect.fail(
        new EncodeError({
          message: declarations
            .map(
              ({ database, name }) =>
                `External table ${database}.${name} cannot be written: the ${rules.model.subsetName} subset has no external objects yet`,
            )
            .join("; "),
        }),
      );
    }
    // MYF-03 S3 review turn 10: the case-aware external/namespace scope check, canonical-only.
    // fromSchema's full encode/reparse walk already reports these CaseMismatch diagnostics with
    // all managed diagnostics, in its own channel and precedence, so the shared gateway does not
    // return them early; canonical, which omits the externals, runs the limited check here,
    // after the closed-profile refusal so a closed profile keeps its capability message.
    yield* checkExternalNamespaceCases(model).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    // Review turn 20, blocker 6: the whole-model external-reference gate, canonical-only for the
    // same reason — a managed foreign key or view read that may alias an external declaration is
    // refused before the externals are omitted, which once kept the aliased reference silently.
    // Purely managed references are not read, so canonical's managed leniency is unchanged.
    yield* checkExternalReferenceCases(model).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    // Review turn 22, item 2: the declaration-alias scan, canonical-only for the same reason —
    // every external identity is compared with the managed tables and views by the shared
    // full-identity rule before the externals are omitted, which once dropped such pairs
    // silently (the gateway proves declarations in an external-only model that cannot see the
    // managed relations). Exact duplicates and proven ASCII pairs are not flagged, so
    // canonical's managed leniency and pure-ASCII behavior are unchanged.
    yield* checkExternalDeclarationAliases(model).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    const pairOf = (options: unknown) => pairUnder(rules.model.charsets, options);
    const namespaces: DatabaseNamespace[] = (model.namespaces ?? [])
      .map((namespace) => ({
        ...namespace,
        options: charsetOptions(pairOf(namespace.options) ?? defaults.server),
      }))
      .toSorted(byName);
    const databases = new Map(
      namespaces.map((namespace) => [namespace.name, pairOf(namespace.options)!]),
    );
    const tables = model.tables
      .map((table) => {
        const schema = table.identity.schema;
        const pair =
          pairOf(table.options) ??
          (schema === undefined ? defaults.connection : (databases.get(schema) ?? defaults.server));
        return canonicalTable(rules, table, pair);
      })
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    const views = (model.views ?? [])
      .map(canonicalView)
      .toSorted((left, right) => byIdentity(left.identity, right.identity));
    return { namespaces, tables, ...(views.length ? { views } : {}) };
  }).pipe(
    Effect.catchDefect(() =>
      Effect.fail(
        new EncodeError({
          message: "Database model contains malformed values the subset cannot read",
        }),
      ),
    ),
  );
