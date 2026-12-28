import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { DeclareExternalTable, ExternalTableElement } from "../codecs/declare-external.ts";
import { fromDataType, toDataType } from "./data-type.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { compareNameParts, foldKey, isAsciiName, referencePartKey } from "./names.ts";
import type { ModelRules } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * The model of `DECLARE EXTERNAL TABLE` (ADR 0065 Decision 10.4, Option A): a core `DatabaseTable`
 * outside the managed scope, carrying only what the declaration states. It reuses the column
 * model's type and nullability terms, but none of the managed table's machinery (`tableModel`,
 * `tableIndexes`, `normalForm`): no indexes, no options, no charset inheritance, no derived names.
 * Writing a model back to declarations belongs to the canonical slice.
 *
 * Reference resolution (MYF-03 S2b) reads this model only: a foreign key or a view FROM clause
 * resolves against a declaration the walk has already reached, and a foreign key's parent match
 * uses the Option A `properties.columns` keys exactly — ordered column keys and arity, nothing
 * derived. The declaration registry itself stays write-only for managed statements.
 */

/**
 * The model of an external table declaration, reporting its diagnostics. A column keeps its
 * declared name, its key is the folded name, and only an explicit `NOT NULL` constrains it; an
 * inline or table key becomes an unnamed `PrimaryKey` or `Unique` constraint whose `columns` are
 * the folded column keys in written order, the primary key first.
 *
 * The declaration is validated over its folded column keys once every element is read, so a key
 * may name a later column. As in the managed table model, only the first primary key is kept (later
 * ones are reported and dropped), and every column a kept key names must be declared.
 */
export const externalTableModel = (
  statement: DeclareExternalTable,
  report: Report,
  rules: ModelRules,
): DatabaseTable => {
  const identity = relationIdentity(statement.database, statement.name);
  const label = `External table ${relationLabel(identity)}`;
  const columns: DatabaseColumn[] = [];
  const keys: Constraint[] = [];
  const key = (kind: "PrimaryKey" | "Unique", names: readonly string[]) =>
    keys.push({ kind, properties: { columns: names.map(foldKey) } });
  for (const element of statement.elements) {
    if (element._tag !== "Column") {
      key(element._tag, element.columns);
      continue;
    }
    const columnKey = foldKey(element.name);
    const dataType = toDataType(element.type, rules.charsets);
    if (Result.isFailure(dataType)) {
      report("InvalidDataType", `Column ${element.name}: ${dataType.failure.message}`, columnKey);
    }
    columns.push({
      constraints: element.notNull === true ? [{ kind: "NotNull", properties: {} }] : [],
      dataType: Result.isSuccess(dataType) ? dataType.success : null,
      key: columnKey,
      name: element.name,
    });
    if (element.key !== undefined) {
      key(element.key === "PRIMARY KEY" ? "PrimaryKey" : "Unique", [element.name]);
    }
  }
  const declared = new Set(columns.map((column) => column.key));
  let primary: Constraint | undefined;
  const uniques: Constraint[] = [];
  for (const item of keys) {
    if (item.kind !== "PrimaryKey") {
      uniques.push(item);
    } else if (primary === undefined) {
      primary = item;
    } else {
      report("MultiplePrimaryKeys", `${label} declares more than one PRIMARY KEY`);
    }
  }
  const known = (owner: string, item: Constraint) => {
    for (const name of item.properties["columns"] as readonly string[]) {
      if (!declared.has(name)) {
        report(
          "UnknownColumn",
          `${owner} of ${label.toLowerCase()} refers to unknown column ${name}`,
        );
      }
    }
  };
  if (primary !== undefined) {
    known("The primary key", primary);
  }
  for (const item of uniques) {
    known("A unique key", item);
  }
  return {
    columns,
    constraints: [...(primary === undefined ? [] : [primary]), ...uniques],
    identity,
    name: identity.name,
    options: {},
  };
};

/**
 * The own keys a seed may carry at each level: exactly what an Option A declaration states — no
 * comments, indexes or other diagnosable content, which a seed must never emit.
 */
const seedTableKeys: ReadonlySet<string> = new Set([
  "columns",
  "constraints",
  "identity",
  "name",
  "options",
]);
const seedColumnKeys: ReadonlySet<string> = new Set(["constraints", "dataType", "key", "name"]);
const seedConstraintKeys: ReadonlySet<string> = new Set(["kind", "properties"]);
const keyPropertiesKeys: ReadonlySet<string> = new Set(["columns"]);

/**
 * A seed column, validated whole against the Option A column shape `externalTableSyntax` enforces
 * for authored declarations: supported own keys, a name with its folded key, at most one unnamed
 * empty-property NOT NULL, and a data type the subset reads with a canonical charset pair.
 * Returns the normalized column, or `undefined` when any part is invalid.
 */
const seedColumnOf = (column: unknown, rules: ModelRules): DatabaseColumn | undefined => {
  if (!isRecord(column) || unknownKey(column, seedColumnKeys) !== undefined) {
    return undefined;
  }
  const name = column["name"];
  const key = column["key"];
  if (typeof name !== "string" || typeof key !== "string" || key !== foldKey(name)) {
    return undefined;
  }
  const items: unknown = column["constraints"];
  if (!Array.isArray(items)) {
    return undefined;
  }
  const constraints: Constraint[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      unknownKey(item, seedConstraintKeys) !== undefined ||
      item["kind"] !== "NotNull" ||
      !isRecord(item["properties"]) ||
      Object.keys(item["properties"]).length !== 0
    ) {
      return undefined;
    }
    constraints.push({ kind: "NotNull", properties: {} });
  }
  if (constraints.length > 1) {
    return undefined;
  }
  // The data type the subset reads, with a canonical charset pair when one is declared. Bounds
  // and canonicalization are deliberately not checked here — `fromDataType` leaves them to the
  // caller's reparse, and `seedTablesOf` runs that complete read-back proof before the table is
  // deduplicated or read, so no partial duplicate list of bounds is maintained. The validated
  // original is emitted: it is the model shape the writer's reader accepts.
  const dataType = fromDataType(column["dataType"]);
  if (Result.isFailure(dataType)) {
    return undefined;
  }
  const { charset, collation } = dataType.success;
  if (
    (charset !== undefined || collation !== undefined) &&
    !rules.charsets.isCanonicalPair(charset, collation)
  ) {
    return undefined;
  }
  return { constraints, dataType: column["dataType"] as SchemaValue, key, name };
};

/**
 * A seed table key, validated whole against the Option A key shape: an unnamed primary or unique
 * constraint whose single `properties.columns` is a nonempty string array of declared folded
 * column keys, each named at most once. Returns the normalized constraint, or `undefined`.
 */
const seedKeyOf = (item: unknown, declared: ReadonlySet<string>): Constraint | undefined => {
  if (!isRecord(item) || unknownKey(item, seedConstraintKeys) !== undefined) {
    return undefined;
  }
  const kind = item["kind"];
  if (kind !== "PrimaryKey" && kind !== "Unique") {
    return undefined;
  }
  const properties: unknown = item["properties"];
  if (!isRecord(properties) || unknownKey(properties, keyPropertiesKeys) !== undefined) {
    return undefined;
  }
  const columns: unknown = properties["columns"];
  if (!Array.isArray(columns) || columns.length === 0) {
    return undefined;
  }
  const keys: string[] = [];
  for (const column of columns) {
    if (typeof column !== "string" || !declared.has(column) || keys.includes(column)) {
      return undefined;
    }
    keys.push(column);
  }
  return { kind, properties: { columns: keys } };
};

/**
 * A seed table, validated whole and atomically against the Option A declaration shape that
 * `externalTableSyntax` enforces for authored declarations: supported own keys at every level, a
 * catalog-free identity whose name equals the table name (with a database when qualified — an
 * unqualified seed is valid but never visible), empty options, columns with folded keys and
 * NotNull-only constraints, and unnamed ordered full-column primary/unique keys resolving to the
 * declared columns, at most one primary key. Returns the normalized table — nothing partial and
 * nothing extra — or `undefined` when any part is invalid. The shape is necessary but not
 * sufficient: datatype bounds, canonicalization and the identifier rules are deliberately not
 * duplicated here, `fromDataType` leaving them to the caller's reparse — `seedTablesOf` completes
 * the validation with the caller's complete declaration read-back proof before the table is
 * deduplicated or read.
 */
const seedTableOf = (entry: unknown, rules: ModelRules): DatabaseTable | undefined => {
  if (!isRecord(entry) || unknownKey(entry, seedTableKeys) !== undefined) {
    return undefined;
  }
  const identity: unknown = entry["identity"];
  if (
    !isRecord(identity) ||
    unknownKey(identity, identityKeys) !== undefined ||
    identity["catalog"] !== undefined
  ) {
    return undefined;
  }
  const name = identity["name"];
  const schema = identity["schema"];
  if (
    typeof name !== "string" ||
    (schema !== undefined && typeof schema !== "string") ||
    entry["name"] !== name
  ) {
    return undefined;
  }
  const options: unknown = entry["options"];
  if (!isRecord(options) || Object.keys(options).length !== 0) {
    return undefined;
  }
  const columnsIn: unknown = entry["columns"];
  const constraintsIn: unknown = entry["constraints"];
  if (!Array.isArray(columnsIn) || !Array.isArray(constraintsIn)) {
    return undefined;
  }
  const columns: DatabaseColumn[] = [];
  const declared = new Set<string>();
  for (const columnIn of columnsIn) {
    const column = seedColumnOf(columnIn, rules);
    if (column === undefined || declared.has(column.key)) {
      return undefined;
    }
    declared.add(column.key);
    columns.push(column);
  }
  const constraints: Constraint[] = [];
  let primary = false;
  for (const item of constraintsIn) {
    const constraint = seedKeyOf(item, declared);
    if (constraint === undefined) {
      return undefined;
    }
    if (constraint.kind === "PrimaryKey") {
      if (primary) {
        return undefined;
      }
      primary = true;
    }
    constraints.push(constraint);
  }
  return {
    columns,
    constraints,
    identity: schema === undefined ? { name } : { name, schema },
    name,
    options: {},
  };
};

/**
 * The seed tables of a per-call `externals` option (MYF-03 S4 review): total and atomic per
 * table. A container that is not a record, or whose `tables` is not an array, is no seed and
 * never throws. Each entry is validated whole — its Option A shape first, then the caller's
 * complete declaration read-back proof, both before deduplication; an invalid entry is skipped
 * atomically, contributing no identity, column or constraint, never winning first-key-wins, and
 * never reaching the result, a reference or the use callback. Only table seeds exist so far:
 * the other external kinds arrive with their roadmaps. Plain JSON-restored data is the
 * contract: arbitrary accessors and proxies are not guarded.
 */
export const seedTablesOf = (
  externals: unknown,
  rules: ModelRules,
  prove: (table: DatabaseTable) => Effect.Effect<boolean>,
): Effect.Effect<readonly DatabaseTable[]> =>
  Effect.gen(function* () {
    if (!isRecord(externals)) {
      return [];
    }
    const entries: unknown = externals["tables"];
    if (!Array.isArray(entries)) {
      return [];
    }
    const seen = new Set<string>();
    const tables: DatabaseTable[] = [];
    for (const entry of entries) {
      const table = seedTableOf(entry, rules);
      if (table === undefined) {
        continue;
      }
      const key = tableKey(table.identity);
      if (seen.has(key)) {
        continue;
      }
      // The read-back proof runs before the key is marked, so an entry it refuses never wins
      // first-key-wins over a later valid one.
      if (!(yield* prove(table))) {
        continue;
      }
      seen.add(key);
      tables.push(table);
    }
    return tables;
  });

/**
 * The primary or unique key of the declaration on exactly `columns`, in the written order and
 * arity (ADR 0065 Decision 10.4, Option A), if one exists. The keys are full-column ordered
 * column keys, so no permutation, leading subset, prefix, functional or mixed part, or nonunique
 * key satisfies a reference, and no implicit primary-key resolution applies: MySQL authored
 * foreign keys name their referenced columns explicitly.
 */
export const externalKey = (
  table: DatabaseTable,
  columns: readonly string[],
): Constraint | undefined =>
  table.constraints.find((item) => {
    if (item.kind !== "PrimaryKey" && item.kind !== "Unique") {
      return false;
    }
    const key = isRecord(item.properties) ? item.properties["columns"] : undefined;
    return (
      Array.isArray(key) &&
      key.length === columns.length &&
      key.every((column, index) => column === columns[index])
    );
  });

/** Whether the declaration carries such a key (`externalKey`). */
const hasExternalKey = (table: DatabaseTable, columns: readonly string[]): boolean =>
  externalKey(table, columns) !== undefined;

/**
 * Reports why a foreign key's reference to the external table `parent` does not resolve, with the
 * diagnostics `checkReference` gives for a managed parent: every referenced column must be
 * declared, the column counts must agree, and the referenced columns must be a declared primary or
 * unique key exactly, in order and arity (`hasExternalKey`).
 */
export const checkExternalReference = (
  constraint: Constraint,
  parent: DatabaseTable,
  report: Report,
): void => {
  const label = relationLabel(parent.identity);
  const referenced = constraint.properties["referencedColumns"] as readonly string[];
  const absent = referenced.find((name) => !parent.columns.some((column) => column.key === name));
  if (absent !== undefined) {
    report("UndeclaredColumn", `${absent} is not a column of ${label}`, absent, {
      column: absent,
      table: parent.identity,
    });
  } else if (referenced.length !== (constraint.properties["columns"] as readonly string[]).length) {
    report("IncompatibleChange", "the foreign key and its reference differ in column count");
  } else if (!hasExternalKey(parent, referenced)) {
    report(
      "MissingReferencedKey",
      `table ${label} has no primary key or unique index on (${referenced.join(", ")})`,
    );
  }
};

/**
 * The reached external declarations a reference resolves against (MYF-03 S2b), indexed by exact
 * table key and by a case-folded key of database and name. Both keep the first declaration of a
 * key, as a managed relation keeps its first CREATE TABLE.
 */
export interface VisibleExternals {
  readonly byCaseKey: ReadonlyMap<string, DatabaseTable>;
  readonly byKey: ReadonlyMap<string, DatabaseTable>;
}

/**
 * A declaration event of the document, dated by its statement position (MYF-03 S2b): an authored
 * external table declaration or a managed relation declaration (CREATE TABLE, CREATE VIEW, RENAME
 * TABLE destination). Forward-reference decisions use only the events later than the reference,
 * so an earlier declaration that a DROP or RENAME removed cannot suppress a forward external.
 */
export interface DeclarationEvent {
  readonly external: boolean;
  readonly identity: TableIdentity;
  readonly position: number;
}

/**
 * What a reference resolves against beyond the managed tables (MYF-03 S2b): the reached external
 * declarations; the case-folded database-and-name keys of the live managed relations and views,
 * which take precedence over any external lookup so the base managed diagnostic is preserved; and
 * the document's dated declaration events, with the referencing statement's position, for
 * forward-reference decisions.
 */
export interface ReferenceContext {
  /**
   * The exact-keyed visible seeds whose database may alias a live managed namespace, mapped to
   * that namespace's spelling (review turn 21 blocker 2). An exact reference to such a seed is
   * ambiguous — it may name the managed database's object — and is refused with the dedicated
   * diagnostic before any validation attribution or use recording. Absent when no seed is
   * ambiguous; the ambiguity clears when the namespace is dropped.
   */
  readonly ambiguousSeeds?: ReadonlyMap<string, string>;
  readonly events: readonly DeclarationEvent[];
  readonly externals: VisibleExternals;
  readonly managedCaseKeys: ReadonlySet<string>;
  readonly position: number;
  /**
   * Records a foreign key's use of the external table it resolved against, with the referenced
   * columns (MYF-03 S4, ADR 0038 Decision 1). Absent when no callback was given.
   */
  readonly recordUse?: (table: DatabaseTable, columns: readonly string[]) => void;
}

/**
 * The fail-closed reference key of an identity (decision 2026-12-25 item 11): each part folds
 * with the proven ASCII fold when it is pure ASCII and keeps its exact spelling when it carries
 * any non-ASCII character, because no non-ASCII fold is proven (MySQL stored ΟΣ as οσ where
 * JavaScript folds to ος, and İ as i where JavaScript produces i+U+0307). Exact non-ASCII
 * spellings match; unproven non-ASCII aliases do not, and no Unicode mapping is invented. For
 * ASCII identities the key is byte-identical to the old `caseKey` fold, which the managed
 * registries keep for purely managed diagnostics.
 */
export const externalReferencePartKey = (identity: TableIdentity): string =>
  JSON.stringify([
    identity.schema === undefined ? null : referencePartKey(identity.schema),
    referencePartKey(identity.name),
  ]);

/**
 * The fail-closed declaration-registry key of an identity (decision 2026-12-25 item 11): the
 * database spelling exact, as the managed `relationCaseKey` keeps it, and the name compared by
 * the fail-closed part key. For ASCII names it is byte-identical to `relationCaseKey`, so every
 * ASCII declaration registry behaves exactly as before; a non-ASCII name keys exactly instead of
 * through the unproven JavaScript fold, so two spellings that may alias no longer collide as a
 * proven case pair — the caller refuses them with the dedicated diagnostic instead.
 */
export const externalDeclarationKey = (identity: TableIdentity): string =>
  JSON.stringify([identity.schema ?? null, referencePartKey(identity.name)]);

/** Whether an identity carries a non-ASCII part — the parts no proven fold may change. */
const hasNonAsciiPart = (identity: TableIdentity): boolean =>
  (identity.schema !== undefined && !isAsciiName(identity.schema)) || !isAsciiName(identity.name);

/** The direction of a possible non-ASCII alias (fail-closed non-ASCII, decision 2026-12-25 item 11). */
export type NonAsciiAliasCandidate =
  | { readonly candidate: TableIdentity; readonly kind: "declaration" }
  | { readonly kind: "target" };

/**
 * Whether an unresolved qualified reference may alias a non-ASCII declaration, and in which
 * direction (fail-closed non-ASCII, decision 2026-12-25 item 11, review turn 20 blocker 2). The
 * candidacy compares BOTH identity parts with `compareNameParts` — it never labels a target
 * blindly and never requires an exact schema spelling (review turn 21 blocker 1):
 * - a declaration is a candidate whenever NEITHER part is proven distinct and AT LEAST ONE part
 *   is unproven — the full-identity possible-alias rule; exact pairs resolved and proven ASCII
 *   variants were reported before this check runs, so a candidate here is an unproven pair;
 * - the verdict names the side that carries the non-ASCII spelling: `target` when the reference
 *   itself does, `declaration` with the candidate otherwise, so every message stays truthful.
 *
 * A reference whose parts are proven distinct from every declaration — an all-ASCII name whose
 * proven fold differs, an all-ASCII database whose proven fold differs — is genuinely missing
 * and keeps its ordinary absence. Purely managed documents involve no externals and keep their
 * managed behavior untouched, and managed declarations never trigger this — only external ones
 * do. The function is total: an ill-typed identity (a JSON-restored model the shape gates have
 * not refused yet) yields no verdict rather than a defect, and the writer refuses it with its
 * own typed error.
 *
 * The candidacy is deliberately fail-closed wherever a non-ASCII character is involved (review
 * turn 21 blocker 3): no code-point length or position premise is claimed, so an unresolved
 * reference near a non-ASCII declaration — including a different-length true-missing name — is
 * refused too. That over-refusal is the documented price of inventing no Unicode mapping; the
 * native-proven İ/i and ΟΣ/οσ directions stay refused either way.
 */
export const nonAsciiAliasCandidate = (
  externals: VisibleExternals,
  events: readonly DeclarationEvent[],
  identity: TableIdentity,
): NonAsciiAliasCandidate | undefined => {
  if (typeof identity?.name !== "string") {
    return undefined;
  }
  if (identity.schema !== undefined && typeof identity.schema !== "string") {
    return undefined;
  }
  const externalEvents = events.filter((event) => event.external);
  if (externals.byKey.size === 0 && externalEvents.length === 0) {
    return undefined; // purely managed document: managed behavior untouched
  }
  if (identity.schema === undefined) {
    return undefined; // unqualified references stay in the connection database
  }
  const schema = identity.schema;
  const key = tableKey(identity);
  const folded = externalReferencePartKey(identity);
  const declared = [
    ...[...externals.byKey.values()].map((table) => table.identity),
    ...externalEvents.map((event) => event.identity),
  ];
  const candidate = declared.find((item) => {
    if (
      typeof item?.name !== "string" ||
      item.schema === undefined ||
      typeof item.schema !== "string" ||
      tableKey(item) === key ||
      externalReferencePartKey(item) === folded
    ) {
      return false; // exact pairs resolved and proven variants reported before this check runs
    }
    const schemaRelation = compareNameParts(schema, item.schema);
    const nameRelation = compareNameParts(identity.name, item.name);
    return (
      schemaRelation !== "distinct" &&
      nameRelation !== "distinct" &&
      (schemaRelation === "unproven" || nameRelation === "unproven")
    );
  });
  if (candidate === undefined) {
    return undefined;
  }
  return hasNonAsciiPart(identity) ? { kind: "target" } : { candidate, kind: "declaration" };
};

/**
 * The truthful reason tail of the dedicated diagnostic, naming the side that carries the
 * non-ASCII spelling (fail-closed non-ASCII, decision 2026-12-25 item 11). Appended to a clause
 * that names the reference, as in `refers to table ext.οσ ${reason}`.
 */
export const nonAsciiAliasReason = (
  alias: NonAsciiAliasCandidate,
  identity: TableIdentity,
): string =>
  alias.kind === "target"
    ? "whose spelling carries non-ASCII characters and matches no declaration exactly: no Unicode fold is proven, so a possible case alias is refused; write the exact stored spelling"
    : `which matches no declaration exactly; database ${identity.schema} declares the non-ASCII spelling ${relationLabel(alias.candidate)}, which no proven fold can compare, so a possible case alias is refused; write the exact stored spelling`;

/**
 * The reached external declaration whose database and name spellings differ only by case from
 * `identity`, if one exists. An exact-key match is a resolution, not a variant, and is left to
 * the caller, which looks it up first. Detection uses the fail-closed part key: an ASCII part
 * folds provenly, a non-ASCII part must match exactly, so an unproven non-ASCII alias is not
 * reported as a case variant — the caller refuses it with the dedicated diagnostic instead.
 */
export const caseVariantExternal = (
  externals: VisibleExternals,
  identity: TableIdentity,
): DatabaseTable | undefined =>
  externals.byKey.has(tableKey(identity))
    ? undefined
    : externals.byCaseKey.get(externalReferencePartKey(identity));

/**
 * The forward-reference decision for a target at `position` (MYF-03 S2b): the earliest later
 * external declaration whose database and name case-match the target, with whether any later
 * external declaration matches its exact key. `undefined` when no later external declaration
 * case-matches, or when a later managed declaration case-matches — a managed declaration, reached
 * or not, keeps the base managed behavior and its forward leniency. Matching uses the fail-closed
 * part key, so a non-ASCII alias of a later declaration is not a forward case variant — the
 * caller refuses it with the dedicated diagnostic instead.
 */
export const forwardExternalDeclaration = (
  events: readonly DeclarationEvent[],
  position: number,
  identity: TableIdentity,
): { readonly event: DeclarationEvent; readonly exact: boolean } | undefined => {
  const folded = externalReferencePartKey(identity);
  const later = events.filter(
    (event) => event.position > position && externalReferencePartKey(event.identity) === folded,
  );
  if (later.some((event) => !event.external)) {
    return undefined;
  }
  const external = later.filter((event) => event.external);
  const first = external[0];
  return first === undefined
    ? undefined
    : {
        event: first,
        exact: external.some((event) => tableKey(event.identity) === tableKey(identity)),
      };
};

// From the model back to the AST (MYF-03 S3), and the shape gate every reader of a model's
// externals runs first (MYF-03 S3 review): no core traversal may ever see a malformed external.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const malformed = (detail?: string) =>
  refuse(`Database model contains malformed externals${detail === undefined ? "" : `: ${detail}`}`);

/** The own keys a declaration can carry, at each level of an external model. */
const containerKeys: ReadonlySet<string> = new Set([
  "databases",
  "enums",
  "extensions",
  "foreignData",
  "functions",
  "publications",
  "roles",
  "tables",
  "tablespaces",
]);
const identityKeys: ReadonlySet<string> = new Set(["catalog", "name", "schema"]);
const tableKeys: ReadonlySet<string> = new Set([
  "columns",
  "comment",
  "constraints",
  "identity",
  "indexes",
  "name",
  "options",
]);
const columnKeys: ReadonlySet<string> = new Set([
  "comment",
  "constraints",
  "dataType",
  "key",
  "name",
]);
const constraintKeys: ReadonlySet<string> = new Set(["comment", "kind", "properties"]);
const functionKeys: ReadonlySet<string> = new Set([
  "comment",
  "definition",
  "identity",
  "name",
  "signature",
]);

/** The first own key of `value` outside `allowed`, if any. */
const unknownKey = (value: object, allowed: ReadonlySet<string>) =>
  Object.keys(value).find((key) => !allowed.has(key));

/**
 * Whether an external table entry tree carries a comment anywhere core's comment traversal
 * reads one — the table, its columns and their constraints, its constraints, its indexes.
 */
const carriesComment = (entry: Readonly<Record<string, unknown>>): boolean => {
  if (entry["comment"] !== undefined) {
    return true;
  }
  for (const key of ["columns", "constraints", "indexes"] as const) {
    const items: unknown = entry[key];
    if (!Array.isArray(items)) {
      continue;
    }
    for (const item of items) {
      if (!isRecord(item)) {
        continue;
      }
      if (item["comment"] !== undefined) {
        return true;
      }
      const nested: unknown = item["constraints"];
      if (
        Array.isArray(nested) &&
        nested.some((constraint) => isRecord(constraint) && constraint["comment"] !== undefined)
      ) {
        return true;
      }
    }
  }
  return false;
};

const checkTableEntryShape = (
  entry: Readonly<Record<string, unknown>>,
): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    for (const key of ["columns", "constraints", "indexes"] as const) {
      const items: unknown = entry[key];
      if (items === undefined) {
        continue;
      }
      if (!Array.isArray(items)) {
        return yield* malformed(`an external table's "${key}" is not an array`);
      }
      for (const item of items) {
        if (!isRecord(item)) {
          return yield* malformed(`an external table's "${key}" entry is not a record`);
        }
        if (key === "columns") {
          const constraints: unknown = item["constraints"];
          if (constraints !== undefined) {
            if (!Array.isArray(constraints)) {
              return yield* malformed("an external column's constraints are not an array");
            }
            for (const constraint of constraints) {
              if (!isRecord(constraint)) {
                return yield* malformed("an external column constraint is not a record");
              }
            }
          }
        }
      }
    }
    // Core's comment traversal builds labels from the identity of any commented object.
    if (carriesComment(entry) && !isRecord(entry["identity"])) {
      return yield* malformed("a commented external table has no identity record");
    }
  });

const checkFunctionEntryShape = (
  entry: Readonly<Record<string, unknown>>,
): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    const unknown = unknownKey(entry, functionKeys);
    if (unknown !== undefined) {
      return yield* malformed(`an external function has an unknown key ${JSON.stringify(unknown)}`);
    }
    const identity: unknown = entry["identity"];
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      return yield* malformed("an external function has no identity record with a name");
    }
    const unknownIdentity = unknownKey(identity, identityKeys);
    if (unknownIdentity !== undefined) {
      return yield* malformed(
        `an external function identity has an unknown key ${JSON.stringify(unknownIdentity)}`,
      );
    }
    if (!Array.isArray(entry["signature"])) {
      return yield* malformed("an external function has no signature array");
    }
    if (!isRecord(entry["definition"])) {
      return yield* malformed("an external function has no definition record");
    }
  });

const checkEnumEntryShape = (
  entry: Readonly<Record<string, unknown>>,
): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    const identity: unknown = entry["identity"];
    if (!isRecord(identity) || typeof identity["name"] !== "string") {
      return yield* malformed("an external enum has no identity record with a name");
    }
    const unknownIdentity = unknownKey(identity, identityKeys);
    if (unknownIdentity !== undefined) {
      return yield* malformed(
        `an external enum identity has an unknown key ${JSON.stringify(unknownIdentity)}`,
      );
    }
  });

const checkExtensionEntryShape = (
  entry: Readonly<Record<string, unknown>>,
): Effect.Effect<void, EncodeError> =>
  typeof entry["name"] === "string" ? Effect.void : malformed("an external extension has no name");

/**
 * The defensive shape gate of a model's externals (MYF-03 S3 review). It enforces the exact
 * own-key allowlist of the externals container and the shapes every core traversal reads —
 * records where records are read, arrays where arrays are iterated, a function's identity,
 * signature and definition, an enum's identity, an extension's name — so `enumObjects`,
 * `commentObjects`, `extensionObjects`, `externalObjects` and `validateDatabase` can never
 * defect on a JSON-restored model: every malformed input fails as an `EncodeError`. Content
 * rules belong to the writer; this gate only makes the traversals total, and it runs before
 * every one of them.
 */
export const checkExternalShape = (model: DatabaseSchema): Effect.Effect<void, EncodeError> =>
  Effect.gen(function* () {
    const externals: unknown = model.externals;
    if (externals === undefined) {
      return;
    }
    if (!isRecord(externals)) {
      return yield* malformed();
    }
    const unknown = unknownKey(externals, containerKeys);
    if (unknown !== undefined) {
      return yield* malformed(`unknown key ${JSON.stringify(unknown)}`);
    }
    for (const key of ["enums", "extensions", "functions", "tables"] as const) {
      const entries: unknown = externals[key];
      if (entries === undefined) {
        continue;
      }
      if (!Array.isArray(entries)) {
        return yield* malformed(`"${key}" is not an array`);
      }
      for (const entry of entries) {
        if (!isRecord(entry)) {
          return yield* malformed(`a ${key} entry is not a record`);
        }
        if (key === "tables") {
          yield* checkTableEntryShape(entry);
        } else if (key === "functions") {
          yield* checkFunctionEntryShape(entry);
        } else if (key === "enums") {
          yield* checkEnumEntryShape(entry);
        } else {
          yield* checkExtensionEntryShape(entry);
        }
      }
    }
  });

/**
 * The constraints of an external table in canonical order: the primary key first, the `UNIQUE`
 * constraints in model order. The sort is stable, so nothing else moves.
 */
const primaryKeyFirst = (constraints: readonly Constraint[]): readonly Constraint[] =>
  constraints.toSorted(
    (left, right) => Number(right?.kind === "PrimaryKey") - Number(left?.kind === "PrimaryKey"),
  );

/**
 * The external tables in canonical order (MYF-03 S3): by table key, each with its primary key
 * first and its `UNIQUE` constraints in model order; columns keep their model order. This is the
 * only ordering the writer and the round-trip comparator canonicalize.
 */
export const orderExternalTables = (tables: readonly DatabaseTable[]): readonly DatabaseTable[] =>
  tables
    .toSorted((left, right) => compareCodePoints(tableKey(left.identity), tableKey(right.identity)))
    .map((table) =>
      Array.isArray(table.constraints)
        ? { ...table, constraints: primaryKeyFirst(table.constraints) }
        : table,
    );

/**
 * The external tables of a model as a comparable value (MYF-03 S3 review): canonical order with
 * the primary key first, and an empty index list dropped (ADR 0020) — the only canonicalization
 * the round-trip proofs apply. The own-key allowlists are enforced separately, before this
 * comparator ever runs, so no unknown key can hide behind it.
 */
export const comparableExternalTables = (schema: DatabaseSchema): SchemaValue => {
  const comparable = (table: DatabaseTable) => {
    const { indexes, ...rest } = table;
    return (indexes?.length ? { ...rest, indexes } : rest) as unknown as SchemaValue;
  };
  return orderExternalTables(schema.externals?.tables ?? []).map(
    comparable,
  ) as unknown as SchemaValue;
};

/**
 * The qualified identity of an external table model: no catalog, no unknown keys, a database and
 * a name equal to the table name. An unqualified identity is refused, as the model refuses an
 * unqualified declaration — the connection database is always managed.
 */
const externalIdentityOf = (
  table: DatabaseTable,
): Effect.Effect<{ readonly database: string; readonly name: string }, EncodeError> => {
  const identity: unknown = isRecord(table) ? table.identity : undefined;
  return isRecord(identity) &&
    unknownKey(identity, identityKeys) === undefined &&
    identity["catalog"] === undefined &&
    typeof identity["schema"] === "string" &&
    typeof table.name === "string" &&
    identity["name"] === table.name
    ? Effect.succeed({ database: identity["schema"], name: table.name })
    : refuse(
        "Database model contains an external table identity unsupported by the subset: no catalog, a database and a name equal to the table name",
      );
};

/**
 * The `DECLARE EXTERNAL TABLE` of an external table model (MYF-03 S3), strictly validated: a
 * qualified identity with no catalog, no unknown keys and a name equal to the table name, empty
 * options, no indexes, exactly the own keys a declaration carries at every level, columns in
 * model order carrying only an empty-property `NotNull` constraint, and only unnamed `PrimaryKey`
 * and `Unique` constraints whose single nonempty `properties.columns` string array resolves to
 * declared folded column keys, each named at most once. A key column is written with the declared
 * spelling of the column it resolves to, not its folded key. Content a declaration cannot carry —
 * options, indexes, unknown keys, named or part-based constraints, repeated, malformed or
 * ambiguous keys, unsupported types — fails with `EncodeError`.
 */
export const externalTableSyntax = (
  table: DatabaseTable,
  rules: ModelRules,
): Effect.Effect<DeclareExternalTable, EncodeError> =>
  Effect.gen(function* () {
    const { database, name } = yield* externalIdentityOf(table);
    const label = `External table ${database}.${name}`;
    const unknownTableKey = unknownKey(table, tableKeys);
    if (unknownTableKey !== undefined) {
      return yield* refuse(
        `${label} has an unknown key ${JSON.stringify(unknownTableKey)}, which a declaration cannot carry`,
      );
    }
    if (!isRecord(table.options) || Object.keys(table.options).length) {
      return yield* refuse(`${label} has options, which a declaration cannot carry`);
    }
    if (table.indexes !== undefined && (!Array.isArray(table.indexes) || table.indexes.length)) {
      return yield* refuse(`${label} has indexes, which a declaration cannot carry`);
    }
    if (!Array.isArray(table.columns) || !Array.isArray(table.constraints)) {
      return yield* refuse(`${label} has malformed columns or constraints`);
    }
    // The declared spelling of each folded column key, so a key is written as its column is
    // declared. A key that names no declared column, or one that two columns share, is refused.
    const declared = new Map<string, string>();
    const elements: ExternalTableElement[] = [];
    for (const column of table.columns as readonly DatabaseColumn[]) {
      if (!isRecord(column)) {
        return yield* refuse(`${label} has a column key that is not its folded name`);
      }
      const unknownColumnKey = unknownKey(column, columnKeys);
      if (unknownColumnKey !== undefined) {
        return yield* refuse(
          `${label} has a column with an unknown key ${JSON.stringify(unknownColumnKey)}, which a declaration cannot carry`,
        );
      }
      if (typeof column.name !== "string" || column.key !== foldKey(column.name)) {
        return yield* refuse(`${label} has a column key that is not its folded name`);
      }
      if (declared.has(column.key)) {
        return yield* refuse(`${label} has two columns with the key ${column.key}`);
      }
      declared.set(column.key, column.name);
      if (!Array.isArray(column.constraints)) {
        return yield* refuse(`${label}: column ${column.name} has malformed constraints`);
      }
      const unknownConstraintKey = column.constraints
        .flatMap((item) => (isRecord(item) ? Object.keys(item) : []))
        .find((key) => !constraintKeys.has(key));
      if (unknownConstraintKey !== undefined) {
        return yield* refuse(
          `${label}: column ${column.name} has a constraint with an unknown key ${JSON.stringify(unknownConstraintKey)}, which a declaration cannot carry`,
        );
      }
      if (
        column.constraints.length > 1 ||
        column.constraints.some(
          (item) =>
            !isRecord(item) ||
            item.kind !== "NotNull" ||
            !isRecord(item.properties) ||
            Object.keys(item.properties).length,
        )
      ) {
        return yield* refuse(
          `${label}: column ${column.name} can only have one unnamed NOT NULL constraint`,
        );
      }
      const type = fromDataType(column.dataType);
      if (Result.isFailure(type)) {
        return yield* refuse(`${label}: column ${column.name}: ${type.failure.message}`);
      }
      const { charset, collation } = type.success;
      if (
        (charset !== undefined || collation !== undefined) &&
        !rules.charsets.isCanonicalPair(charset, collation)
      ) {
        return yield* refuse(
          `${label}: column ${column.name} has an unsupported charset or collation: both are needed, canonical and consistent`,
        );
      }
      elements.push({
        _tag: "Column",
        name: column.name,
        ...(column.constraints.length ? { notNull: true as const } : {}),
        type: type.success,
      });
    }
    // The keys, the primary key first and the `UNIQUE` constraints in model order, each writing
    // its folded column keys as the declared spelling of the column they resolve to.
    let primary: ExternalTableElement | undefined;
    const uniques: ExternalTableElement[] = [];
    for (const item of primaryKeyFirst(table.constraints)) {
      const unknownConstraintKey = isRecord(item) ? unknownKey(item, constraintKeys) : undefined;
      if (unknownConstraintKey !== undefined) {
        return yield* refuse(
          `${label} has a constraint with an unknown key ${JSON.stringify(unknownConstraintKey)}, which a declaration cannot carry`,
        );
      }
      const properties: unknown = isRecord(item) ? item.properties : undefined;
      const columns = isRecord(properties) ? properties["columns"] : undefined;
      if (
        (item?.kind !== "PrimaryKey" && item?.kind !== "Unique") ||
        !isRecord(properties) ||
        Object.keys(properties).length !== 1 ||
        !Array.isArray(columns) ||
        !columns.length ||
        !columns.every((column) => typeof column === "string")
      ) {
        return yield* refuse(`${label} can only have unnamed PRIMARY KEY and UNIQUE constraints`);
      }
      const repeated = columns.find((key, index) => columns.indexOf(key) !== index);
      if (repeated !== undefined) {
        return yield* refuse(
          `${label} has a key naming the column ${String(repeated)} more than once`,
        );
      }
      const names: string[] = [];
      for (const key of columns) {
        const spelling = declared.get(key as string);
        if (spelling === undefined) {
          return yield* refuse(`${label} has a key on undeclared column ${String(key)}`);
        }
        names.push(spelling);
      }
      const element: ExternalTableElement = { _tag: item.kind, columns: names };
      if (item.kind === "PrimaryKey") {
        if (primary !== undefined) {
          return yield* refuse(`${label} declares more than one PRIMARY KEY`);
        }
        primary = element;
      } else {
        uniques.push(element);
      }
    }
    elements.push(...(primary === undefined ? [] : [primary]), ...uniques);
    return { _tag: "DeclareExternalTable", database, elements, name };
  });

/**
 * The `DECLARE EXTERNAL TABLE` statements of a model, including a JSON-restored one, in canonical
 * order (MYF-03 S3): the shape gate first, then the tables by key, each with its primary key
 * first and its `UNIQUE` constraints in model order. Content that a declaration cannot carry
 * fails with `EncodeError`.
 */
export const externalStatements = (
  model: DatabaseSchema,
  rules: ModelRules,
): Effect.Effect<readonly DeclareExternalTable[], EncodeError> =>
  Effect.gen(function* () {
    yield* checkExternalShape(model);
    const tables = model.externals?.tables ?? [];
    for (const table of tables) {
      yield* externalIdentityOf(table);
    }
    return yield* Effect.forEach(orderExternalTables(tables), (table) =>
      externalTableSyntax(table, rules),
    );
  });
