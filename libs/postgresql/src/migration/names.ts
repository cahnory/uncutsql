import { tableKey } from "@uncutsql/core";
import type { Constraint, DatabaseSchema, DatabaseTable, TableIdentity } from "@uncutsql/core";
import { isRecord, stringList } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import { collateKind } from "../model/constraints.ts";
import { defaultNamespace, maxNameBytes } from "../model/identity.ts";
import { figure } from "../model/query-result-types.ts";

/*
 * PostgreSQL 18's default constraint names (ADR 0004 Decision 1, "Constraint names are always
 * explicit"). Lowering writes these names explicitly, so a database built by migrations has the
 * names of one built from the formatted schema. PostgreSQL resolves a collision by appending a
 * counter that depends on creation history; that is not emulated: collisions are detected instead.
 */

/** `NAMEDATALEN`: the buffer size of `ChooseIndexNameAddition` and its foreign-key twin. */
const nameDataLength = maxNameBytes + 1;

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** `pg_mbcliplen`: the longest prefix of at most `length` bytes ending on a character boundary. */
const clip = (bytes: Uint8Array, length: number): number => {
  let end = Math.min(length, bytes.length);
  // A UTF-8 continuation byte (0b10xxxxxx) never starts a character.
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return end;
};

const prefix = (bytes: Uint8Array, length: number): string =>
  text.decode(bytes.subarray(0, clip(bytes, length)));

/**
 * PostgreSQL's `makeObjectName(name1, name2, label)`: `name1[_name2]_label`, shortened to 63
 * bytes by trimming the longer of `name1` and `name2` one byte at a time, each then clipped to a
 * UTF-8 character boundary.
 */
export const makeObjectName = (name1: string, name2: string | undefined, label: string): string => {
  const first = utf8.encode(name1);
  const second = name2 === undefined ? undefined : utf8.encode(name2);
  let firstLength = first.length;
  let secondLength = second?.length ?? 0;
  const available = maxNameBytes - (utf8.encode(label).length + 1) - (second ? 1 : 0);
  while (firstLength + secondLength > available) {
    if (firstLength > secondLength) {
      firstLength--;
    } else {
      secondLength--;
    }
  }
  return [
    prefix(first, firstLength),
    ...(second === undefined ? [] : [prefix(second, secondLength)]),
    label,
  ].join("_");
};

/**
 * `ChooseIndexNameAddition` and `ChooseForeignKeyConstraintNameAddition`: the column names
 * joined with `_`, stopping once the result reaches `NAMEDATALEN` bytes.
 */
export const columnsAddition = (columns: readonly string[]): string => {
  let addition = "";
  let length = 0;
  for (const column of columns) {
    const bytes = utf8.encode(column);
    const part = prefix(bytes, maxNameBytes);
    addition += (length > 0 ? "_" : "") + part;
    length = utf8.encode(addition).length;
    if (length >= nameDataLength) {
      break;
    }
  }
  return addition;
};

/** `<table>_pkey`. */
export const primaryKeyName = (table: string): string => makeObjectName(table, undefined, "pkey");

/** `<table>_<columns>_key`. */
export const uniqueName = (table: string, columns: readonly string[]): string =>
  makeObjectName(table, columnsAddition(columns), "key");

/** The elements of an `EXCLUDE` model, as far as naming reads them. */
export const excludeElements = (item: Constraint): readonly { readonly expression: Expression }[] =>
  (Array.isArray(item.properties["elements"])
    ? item.properties["elements"]
    : []) as unknown as readonly { readonly expression: Expression }[];

/**
 * The name of an `EXCLUDE` written without one (`ChooseIndexName`, then `ChooseRelationName`):
 * `<table>_<columns>_excl`, or with the label `excl1`, `excl2`, … until `taken` does not hold
 * for the name. The columns are those of the elements, then the `INCLUDE` columns.
 */
export const excludeName = (
  table: string,
  elements: readonly { readonly expression: Expression }[],
  include: readonly string[],
  taken: (name: string) => boolean,
): string => {
  const addition = columnsAddition(indexColumnNames(elements, include));
  let name = makeObjectName(table, addition, "excl");
  for (let pass = 1; taken(name); pass++) {
    name = makeObjectName(table, addition, `excl${pass}`);
  }
  return name;
};

/**
 * The name PostgreSQL chooses for the key constraint `item` of the table `table` when it clones
 * it onto a partition (ADR 0056 Decision 5.8; `ChooseIndexName`, then `ChooseRelationName` for a
 * collision): `<table>_pkey`, `<table>_<columns>_key` or `<table>_<columns>_excl`, with the label
 * `pkey1`, `key1`, `excl1`, … until `taken` does not hold for the name.
 */
export const derivedKeyName = (
  table: string,
  item: Constraint,
  taken: (name: string) => boolean,
): string => {
  const include = stringList(item.properties["include"]);
  if (item.kind === "Exclude") {
    return excludeName(table, excludeElements(item), include, taken);
  }
  const label = item.kind === "PrimaryKey" ? "pkey" : "key";
  const addition =
    item.kind === "PrimaryKey"
      ? undefined
      : columnsAddition([...stringList(item.properties["columns"]), ...include]);
  let name = makeObjectName(table, addition, label);
  for (let pass = 1; taken(name); pass++) {
    name = makeObjectName(table, addition, `${label}${pass}`);
  }
  return name;
};

/** `<table>_<columns>_fkey`, from the referencing columns. */
export const foreignKeyName = (table: string, columns: readonly string[]): string =>
  makeObjectName(table, columnsAddition(columns), "fkey");

/**
 * `ChooseIndexColumnNames`: the name of each term (a column's own, an expression's
 * `FigureColname` or `expr`), then each INCLUDE column; a name equal to an earlier one gets the
 * smallest counter that makes it new (`a`, `a1`, `a2`).
 */
const indexColumnNames = (
  terms: readonly { readonly expression: Expression }[],
  include: readonly string[] = [],
): readonly string[] => {
  const result: string[] = [];
  const written = [...terms.map(({ expression }) => figure(expression)[0] ?? "expr"), ...include];
  for (const original of written) {
    let current = original;
    for (let pass = 1; result.includes(current); pass++) {
      // The counter is appended to the name clipped to leave it room (no `_` between).
      const counter = String(pass);
      const bytes = utf8.encode(original);
      current = prefix(bytes, maxNameBytes - counter.length) + counter;
    }
    result.push(current);
  }
  return result;
};

/**
 * PostgreSQL's name of an index written without one (`ChooseIndexName`, then `ChooseRelationName`
 * for a collision): `<table>_<columns>_idx`, or with the label `idx1`, `idx2`, … until `taken`
 * does not hold for the name.
 */
export const derivedIndexName = (
  table: string,
  terms: readonly { readonly expression: Expression }[],
  include: readonly string[] | undefined,
  taken: (name: string) => boolean,
): string => {
  const addition = columnsAddition(indexColumnNames(terms, include));
  let name = makeObjectName(table, addition, "idx");
  for (let pass = 1; taken(name); pass++) {
    name = makeObjectName(table, addition, `idx${pass}`);
  }
  return name;
};

/** `<table>_<column>_not_null`. */
export const notNullName = (table: string, column: string): string =>
  makeObjectName(table, column, "not_null");

/** `<table>_<column>_seq`: the implicit sequence of an identity or serial column. */
export const identitySequenceName = (table: string, column: string): string =>
  makeObjectName(table, column, "seq");

/**
 * The property of an `Identity` constraint that holds its sequence's name when it is not
 * `<table>_<column>_seq` (ADR 0056 Decision 2.9).
 */
export const sequenceNameProperty = "sequenceName";

/**
 * The property of an `Identity` constraint that holds its sequence's persistence (`"logged"` or
 * `"unlogged"`) when it differs from the table's (ADR 0056 Decision 2.9).
 */
export const sequencePersistenceProperty = "sequencePersistence";

/** The sequence of each identity column of `tables`, under the name it has. */
export const identitySequences = (tables: Iterable<DatabaseTable>) =>
  [...tables].flatMap((table) =>
    (table.columns ?? []).flatMap((column) => {
      const identity = (column.constraints ?? []).find((item) => item.kind === "Identity");
      if (identity === undefined) {
        return [];
      }
      const recorded = identity.properties[sequenceNameProperty] as string | undefined;
      return [
        {
          column: column.name,
          /** Whether the name is declared or renamed: a derived name is not taken by replay. */
          explicit: recorded !== undefined,
          name: recorded ?? identitySequenceName(table.name, column.name),
          table: { name: table.name, schema: schemaOf(table.identity) },
        },
      ];
    }),
  );

/** The identity column whose sequence is the relation `key`. */
export const identitySequenceOf = (tables: Iterable<DatabaseTable>, key: string) =>
  identitySequences(tables).find(
    ({ name, table }) => tableKey({ name, schema: table.schema }) === key,
  );

/** The name of the sequence of identity column `column` of `table`, as the model has it. */
export const identitySequenceNameOf = (table: DatabaseTable, column: string): string =>
  identitySequences([table]).find((item) => item.column === column)?.name ??
  identitySequenceName(table.name, column);

/** The sequence a serial column owns (ADR 0022 Decision 3): named as an identity column's. */
export const serialSequenceName = identitySequenceName;

/** The distinct column names an expression reads, in first-read order. */
export const expressionColumns = (expression: unknown): readonly string[] => {
  const columns = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (isRecord(node)) {
      if (node["_tag"] === "ColumnReference" && typeof node["column"] === "string") {
        columns.add(node["column"]);
      }
      Object.values(node).forEach(visit);
    }
  };
  visit(expression);
  return [...columns];
};

/** The columns an `EXCLUDE` constraint reads: its elements, predicate and `INCLUDE` columns. */
export const excludeColumns = (item: Constraint): readonly string[] =>
  item.kind === "Exclude"
    ? [
        ...new Set([
          ...expressionColumns([item.properties["elements"], item.properties["where"]]),
          ...stringList(item.properties["include"]),
        ]),
      ]
    : [];

/** `<table>_<column>_check` when the expression reads exactly one distinct column, else `<table>_check`. */
export const checkName = (table: string, expression: unknown): string => {
  const columns = expressionColumns(expression);
  return makeObjectName(table, columns.length === 1 ? columns[0] : undefined, "check");
};

type ConstraintNameKind = "Check" | "Exclude" | "ForeignKey" | "NotNull" | "PrimaryKey" | "Unique";

/** The name a constraint has in the catalog: the model's own, or the derived one. */
export interface ResolvedConstraintName {
  /** The column of a column-level constraint or of a NOT NULL constraint. */
  readonly column?: string;
  readonly derived: boolean;
  readonly kind: ConstraintNameKind;
  readonly name: string;
}

const ownName = (item: Constraint): string | undefined => {
  const name = item.properties["name"];
  return typeof name === "string" ? name : undefined;
};

const resolved = (
  kind: ConstraintNameKind,
  explicit: string | undefined,
  derive: () => string,
  column?: string,
): ResolvedConstraintName => ({
  ...(column === undefined ? {} : { column }),
  derived: explicit === undefined,
  kind,
  name: explicit ?? derive(),
});

/** The physical kind of a column constraint, or none for `Collate`, `Null`, defaults and generation. */
const columnKinds: Readonly<Record<string, ConstraintNameKind>> = {
  Check: "Check",
  PrimaryKey: "PrimaryKey",
  References: "ForeignKey",
  Unique: "Unique",
};

/** The columns of a table's primary key, from a column or a table constraint. */
export const primaryKeyColumns = (table: DatabaseTable): readonly string[] | undefined => {
  for (const column of table.columns ?? []) {
    if ((column.constraints ?? []).some((item) => item.kind === "PrimaryKey")) {
      return [column.name];
    }
  }
  const constraint = (table.constraints ?? []).find((item) => item.kind === "PrimaryKey");
  return constraint === undefined ? undefined : stringList(constraint.properties["columns"]);
};

/**
 * The resolved names of every constraint PostgreSQL 18 records for a table, in declaration
 * order: column constraints, then table constraints, then one NOT NULL per column that is
 * declared NOT NULL, in a primary key or an identity column. `Collate`, `Null`, `Default`,
 * `Generated` and `Identity` have no constraint name.
 */
export const tableConstraintNames = (table: DatabaseTable): readonly ResolvedConstraintName[] =>
  namedConstraints(table).map(({ constraint: _constraint, ...name }) => name);

/** A resolved name with its constraint; a NOT NULL entry has none. */
export interface NamedConstraint extends ResolvedConstraintName {
  readonly constraint?: Constraint;
}

/** `tableConstraintNames`, each with the constraint of the model it names. */
export const namedConstraints = (table: DatabaseTable): readonly NamedConstraint[] => {
  const name = table.name;
  const names: NamedConstraint[] = [];
  for (const column of table.columns ?? []) {
    for (const item of column.constraints ?? []) {
      const kind = columnKinds[item.kind];
      if (kind === undefined) {
        continue;
      }
      names.push({
        ...resolved(
          kind,
          ownName(item),
          () => {
            switch (kind) {
              case "Check":
                return checkName(name, item.properties["expression"]);
              case "PrimaryKey":
                return primaryKeyName(name);
              case "Unique":
                return uniqueName(name, [column.name]);
              default:
                return foreignKeyName(name, [column.name]);
            }
          },
          column.name,
        ),
        constraint: item,
      });
    }
  }
  for (const item of table.constraints ?? []) {
    const columns = stringList(item.properties["columns"]);
    const add = (kind: ConstraintNameKind, derive: () => string) =>
      names.push({ ...resolved(kind, ownName(item), derive), constraint: item });
    switch (item.kind) {
      case "Check":
        add("Check", () => checkName(name, item.properties["expression"]));
        break;
      case "PrimaryKey":
        add("PrimaryKey", () => primaryKeyName(name));
        break;
      case "Unique":
        // The name lists the INCLUDE columns after the key columns, as PostgreSQL derives it.
        add("Unique", () =>
          uniqueName(name, [...columns, ...stringList(item.properties["include"])]),
        );
        break;
      case "ForeignKey":
        add("ForeignKey", () => foreignKeyName(name, columns));
        break;
      case "Exclude":
        add("Exclude", () =>
          excludeName(
            name,
            excludeElements(item),
            stringList(item.properties["include"]),
            (taken) => names.some((other) => other.name === taken),
          ),
        );
        break;
    }
  }
  const keyColumns = new Set(primaryKeyColumns(table) ?? []);
  for (const column of table.columns ?? []) {
    const constraints = (column.constraints ?? []).filter((item) => item.kind !== collateKind);
    const notNull = constraints.filter((item) => item.kind === "NotNull");
    if (
      notNull.length ||
      keyColumns.has(column.name) ||
      constraints.some((item) => item.kind === "Identity")
    ) {
      const explicit = notNull.map(ownName).find((item) => item !== undefined);
      names.push(resolved("NotNull", explicit, () => notNullName(name, column.name), column.name));
    }
  }
  return names;
};

/** A derived name that PostgreSQL would not assign as is, because another object has it. */
export interface NameCollision {
  readonly column?: string;
  readonly name: string;
  readonly table: TableIdentity;
}

export const schemaOf = (identity: TableIdentity): string => identity.schema ?? defaultNamespace;

/** An identity with its schema resolved. */
export const resolvedIdentity = (
  identity: TableIdentity,
): { readonly name: string; readonly schema: string } => ({
  name: identity.name,
  schema: schemaOf(identity),
});

/** `schema.name`, as the diagnostics name an object. */
export const label = (identity: TableIdentity): string => `${schemaOf(identity)}.${identity.name}`;

/** Counts names per namespace: `count(schema, name)`. */
const counter = () => {
  const counts = new Map<string, number>();
  const key = (schema: string, name: string) => JSON.stringify([schema, name]);
  return {
    add: (schema: string, name: string) =>
      counts.set(key(schema, name), (counts.get(key(schema, name)) ?? 0) + 1),
    count: (schema: string, name: string) => counts.get(key(schema, name)) ?? 0,
  };
};

/**
 * The relation names of a namespace other than identity sequences: tables, indexes, views and
 * model sequences (ADR 0022 Decision 5).
 */
const relationNames = (model: DatabaseSchema) => {
  const names = counter();
  for (const sequence of model.sequences ?? []) {
    names.add(schemaOf(sequence.identity), sequence.name);
  }
  for (const table of model.tables) {
    const schema = schemaOf(table.identity);
    names.add(schema, table.name);
    for (const index of table.indexes ?? []) {
      names.add(schema, index.name);
    }
  }
  for (const view of model.views ?? []) {
    names.add(schemaOf(view.identity), view.name);
  }
  return names;
};

/**
 * Derived constraint names equal to another constraint or relation name in the same namespace
 * (the future `DerivedNameCollision`). PostgreSQL would append a counter to such a name, which
 * depends on creation history, so the constraint needs an explicit name.
 */
export const derivedNameCollisions = (model: DatabaseSchema): readonly NameCollision[] => {
  const relations = relationNames(model);
  const constraints = counter();
  const resolvedNames = model.tables.map((table) => {
    const names = tableConstraintNames(table);
    for (const item of names) {
      constraints.add(schemaOf(table.identity), item.name);
    }
    return { names, table };
  });
  return resolvedNames.flatMap(({ names, table }) => {
    const schema = schemaOf(table.identity);
    return names
      .filter(
        (item) =>
          item.derived &&
          constraints.count(schema, item.name) + relations.count(schema, item.name) > 1,
      )
      .map((item) => ({
        ...(item.column === undefined ? {} : { column: item.column }),
        name: item.name,
        table: { name: table.name, schema },
      }));
  });
};

/**
 * Identity columns whose implicit sequence name (`<table>_<column>_seq`) is already a relation
 * of the namespace, including a primary-key or unique index, a model sequence or another identity
 * sequence (`ImplicitSequenceNameCollision`). PostgreSQL would silently pick another name (P4c).
 */
export const implicitSequenceCollisions = (model: DatabaseSchema): readonly NameCollision[] => {
  const relations = relationNames(model);
  const sequences = counter();
  for (const table of model.tables) {
    for (const item of tableConstraintNames(table)) {
      if (item.kind === "PrimaryKey" || item.kind === "Unique") {
        relations.add(schemaOf(table.identity), item.name);
      }
    }
  }
  const identities = identitySequences(model.tables);
  for (const { name, table } of identities) {
    sequences.add(table.schema, name);
  }
  return identities
    .filter(
      ({ name, table }) =>
        relations.count(table.schema, name) + sequences.count(table.schema, name) > 1,
    )
    .map(({ column, name, table }) => ({ column, name, table }));
};

/** An identity with the name and, when it differs, the schema of its rename target. */
export const retarget = (identity: TableIdentity, target: TableIdentity): TableIdentity => {
  const schema = target.schema ?? defaultNamespace;
  return {
    ...identity,
    name: target.name,
    ...(schemaOf(identity) === schema ? {} : { schema }),
  };
};

/** The key of a table identity, with its schema resolved. */
export const resolvedTableKey = (identity: TableIdentity): string =>
  tableKey({ name: identity.name, schema: schemaOf(identity) });
