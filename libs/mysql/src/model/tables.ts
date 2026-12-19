import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  MissingObject,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  IndexType,
  KeyPart,
  TableElement,
  TableOption,
} from "../codecs/create-table/types.ts";
import { charsetTypes } from "../codecs/type-name.ts";
import type { TypeNameKey } from "../codecs/type-name.ts";
import { inheritCharset, mysqlCharsetRules } from "./charsets.ts";
import type { CharsetPair, CharsetRules } from "./charsets.ts";
import {
  checkModel,
  columnAttributeModel,
  columnAttributeSyntax,
  foreignKeyModel,
  indexSyntax,
  keyPartColumns,
  primaryKeyModel,
  sortColumnConstraints,
  tableConstraintSyntax,
} from "./constraints.ts";
import { fromDataType, toDataType } from "./data-type.ts";
import { charsetOption, charsetOptions, collationOption, relationLabel } from "./identity.ts";
import { tableIndexes } from "./indexes.ts";
import type { DeclaredKey, GeneratedKey, LiveKey } from "./indexes.ts";
import { foldKey } from "./names.ts";
import type { ModelRules } from "./profile.ts";

/**
 * Reports a diagnostic of the statement being modelled. `column` is the folded column key the
 * message names, when one does; `missing` is the structured identity of the object an
 * `Undeclared<Kind>` diagnostic misses when `table` and `column` do not name it (ADR 0037
 * Decision 3), set by the checks that look a reference up from another object.
 */
export type Report = (
  code: string,
  message: string,
  column?: string,
  missing?: MissingObject,
) => void;

/** Attributes that MySQL accepts at most once per column in the subset. */
const singleAttributes = new Set(["AutoIncrement", "Default", "Generated", "OnUpdate"]);

/**
 * The model of one column definition, without the keys its `PRIMARY KEY` and `UNIQUE` attributes
 * declare, which the table holds. A string column without its own charset pair takes `pair`, its
 * table's. `explicitNull` tells that `NULL` is written.
 */
export const columnModel = (
  element: ColumnDefinition,
  pair: CharsetPair | undefined,
  report: Report,
  rules: ModelRules,
): { readonly column: DatabaseColumn; readonly explicitNull: boolean } => {
  const key = foldKey(element.name);
  const dataType = toDataType(element.type, rules.charsets);
  if (Result.isFailure(dataType)) {
    report("InvalidDataType", `Column ${element.name}: ${dataType.failure.message}`, key);
  }
  const seen = new Set<string>();
  const items: Constraint[] = [];
  for (const attribute of element.attributes as readonly ColumnAttribute[]) {
    if (singleAttributes.has(attribute._tag) && seen.has(attribute._tag)) {
      report(
        "DuplicateAttribute",
        `Column ${element.name} declares ${attribute._tag} more than once`,
        key,
      );
    }
    seen.add(attribute._tag);
    const model = columnAttributeModel(attribute);
    if (
      model !== undefined &&
      !(model.kind === "NotNull" && items.some((i) => i.kind === "NotNull"))
    ) {
      items.push(model);
    }
  }
  if (seen.has("Null") && seen.has("NotNull")) {
    report(
      "ConflictingAttribute",
      `Column ${element.name} is declared both NULL and NOT NULL`,
      key,
    );
  }
  return {
    column: {
      constraints: sortColumnConstraints(items),
      dataType: Result.isSuccess(dataType)
        ? inheritCharset(dataType.success, charsetTypes.has(element.type.name as TypeNameKey), pair)
        : null,
      key,
      name: element.name,
    },
    explicitNull: seen.has("Null"),
  };
};

/**
 * Reports a table with more than one `AUTO_INCREMENT` column (`names`), or one that does not start
 * a key of the primary key, the indexes or the foreign keys.
 */
export const checkAutoIncrement = (
  names: readonly string[],
  label: string,
  primaryKey: Constraint | undefined,
  indexes: readonly DatabaseIndex[],
  constraints: readonly Constraint[],
  report: Report,
): void => {
  if (names.length > 1) {
    report("MultipleAutoIncrement", `${label} has more than one AUTO_INCREMENT column`);
  }
  const parts = primaryKey?.properties["parts"] as readonly SchemaValue[] | undefined;
  const starts = new Set(
    [
      keyPartColumns(parts?.slice(0, 1) ?? []),
      ...indexes.map((index) => keyPartColumns(index.terms.slice(0, 1))),
      ...constraints
        .filter((item) => item.kind === "ForeignKey")
        .map((item) => (item.properties["columns"] as readonly string[]).slice(0, 1)),
    ].flat(),
  );
  for (const name of names) {
    if (!starts.has(foldKey(name))) {
      report(
        "AutoIncrementNotKey",
        `AUTO_INCREMENT column ${name} must be the first column of a key`,
        foldKey(name),
      );
    }
  }
};

/**
 * The model of a `CREATE TABLE`, with the diagnostics of its columns, keys and charsets, and the
 * foreign keys' generated keys the server holds after it (`live`). The table's charset pair is
 * its own options' or else `inherited`, its database's; a string column without its own pair
 * takes the table's. `rules` are the model profile's.
 */
export const tableModel = (
  statement: CreateTable,
  identity: TableIdentity,
  inherited: CharsetPair | undefined,
  report: Report,
  rules: ModelRules,
): { readonly live: readonly LiveKey[]; readonly table: DatabaseTable } => {
  const label = `Table ${relationLabel(identity)}`;
  const own = rules.charsets.optionsCharsetPair(statement.options);
  if (Result.isFailure(own)) {
    report("InvalidCharset", `${label}: ${own.failure.message}`);
  }
  const pair = (Result.isSuccess(own) ? own.success : undefined) ?? inherited;
  const columns: DatabaseColumn[] = [];
  const nullable = new Set<string>();
  const autoIncrement: string[] = [];
  let primaryKey: Constraint | undefined;
  const constraints: Constraint[] = [];
  // Keys and foreign keys' generated keys in source order, named once the table is read.
  const keys: (DeclaredKey | GeneratedKey)[] = [];
  const setPrimaryKey = (parts: readonly KeyPart[]) => {
    if (primaryKey !== undefined) {
      report("MultiplePrimaryKeys", `${label} declares more than one PRIMARY KEY`);
      return;
    }
    primaryKey = primaryKeyModel(parts);
  };
  const addColumn = (element: ColumnDefinition) => {
    const { column, explicitNull } = columnModel(element, pair, report, rules);
    for (const attribute of element.attributes as readonly ColumnAttribute[]) {
      if (attribute._tag === "PrimaryKey") {
        setPrimaryKey([{ column: element.name }]);
      } else if (attribute._tag === "Unique") {
        keys.push({ parts: [{ column: element.name }], unique: true });
      } else if (attribute._tag === "AutoIncrement") {
        autoIncrement.push(element.name);
      }
    }
    if (explicitNull) {
      nullable.add(column.key);
    }
    columns.push(column);
  };
  for (const element of statement.elements as readonly TableElement[]) {
    switch (element._tag) {
      case "ColumnDefinition":
        addColumn(element);
        break;
      case "PrimaryKey":
        if (element.using?.type === "HASH") {
          report("UnsupportedIndexType", `${label}: PRIMARY KEY … USING HASH is not supported`);
        }
        setPrimaryKey(element.keyParts);
        break;
      case "Unique":
        // MySQL names the index after the CONSTRAINT symbol when no index name is written.
        keys.push({
          ...(element.name === undefined
            ? element.constraint === undefined
              ? {}
              : { name: element.constraint }
            : { name: element.name }),
          parts: element.keyParts,
          ...(element.using === undefined ? {} : { using: element.using }),
          unique: true,
        });
        break;
      case "Index":
        keys.push({
          name: element.name,
          parts: element.keyParts,
          unique: false,
          ...(element.using === undefined ? {} : { using: element.using }),
        });
        break;
      case "ForeignKey": {
        const model = foreignKeyModel(element, identity.schema);
        constraints.push(model);
        // Its generated key takes part in naming at this position.
        const name = element.constraint ?? element.name;
        keys.push({
          columns: model.properties["columns"] as readonly string[],
          foreignKey: element.constraint ?? `(${element.columns.join(", ")})`,
          ...(name === undefined ? {} : { name }),
        });
        break;
      }
      case "Check":
        constraints.push(checkModel(element));
        break;
    }
  }
  const spellings = new Map(columns.map((column) => [column.key, column.name]));
  const { indexes, live } = tableIndexes(
    keys,
    primaryKey?.properties["parts"] as readonly SchemaValue[] | undefined,
    `table ${relationLabel(identity)}`,
    report,
    (column) => spellings.get(foldKey(column)) ?? column,
    rules.usableKeyPart,
  );
  // Every referenced column must exist; primary-key columns are NOT NULL.
  const declared = new Set(columns.map((column) => column.key));
  const known = (owner: string, names: readonly string[]) => {
    for (const name of names) {
      if (!declared.has(name)) {
        report(
          "UnknownColumn",
          `${owner} of ${label.toLowerCase()} refers to unknown column ${name}`,
        );
      }
    }
  };
  const primaryColumns =
    primaryKey === undefined ? [] : keyPartColumns(primaryKey.properties["parts"] as never);
  known("The primary key", primaryColumns);
  for (const index of indexes) {
    known(`Index ${index.name}`, keyPartColumns(index.terms));
  }
  for (const item of constraints) {
    if (item.kind === "ForeignKey") {
      known("A foreign key", item.properties["columns"] as readonly string[]);
    }
  }
  const keyed = new Set(primaryColumns);
  const finalColumns = columns.map((column) => {
    if (!keyed.has(column.key)) {
      return column;
    }
    if (nullable.has(column.key)) {
      report(
        "NullablePrimaryKey",
        `Column ${column.name} is in the primary key and cannot be NULL: remove NULL`,
        column.key,
      );
    }
    return column.constraints.some((item) => item.kind === "NotNull")
      ? column
      : {
          ...column,
          constraints: sortColumnConstraints([
            ...column.constraints,
            { kind: "NotNull", properties: {} },
          ]),
        };
  });
  checkAutoIncrement(autoIncrement, label, primaryKey, indexes, constraints, report);
  return {
    live,
    table: {
      columns: finalColumns,
      constraints: [...(primaryKey === undefined ? [] : [primaryKey]), ...constraints],
      identity,
      ...(indexes.length ? { indexes } : {}),
      name: identity.name,
      options: charsetOptions(pair),
    },
  };
};

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The canonical pair of a model's charset options under `charsets`, or a refusal. */
export const optionsPair = (
  owner: string,
  options: unknown,
  charsets: CharsetRules = mysqlCharsetRules,
): Effect.Effect<CharsetPair | undefined, EncodeError> => {
  if (
    !isRecord(options) ||
    Object.keys(options).some((key) => key !== charsetOption && key !== collationOption)
  ) {
    return refuse(
      `${owner} has options unsupported by the subset: only ${charsetOption} and ${collationOption}`,
    );
  }
  const charset = options[charsetOption];
  const collation = options[collationOption];
  if (charset === undefined && collation === undefined) {
    return Effect.succeed(undefined);
  }
  return charsets.isCanonicalPair(charset, collation)
    ? Effect.succeed({ charset: charset as string, collation: collation as string })
    : refuse(
        `${owner} needs both ${charsetOption} and ${collationOption}, canonical and consistent, with a charset among ${charsets.supported("and")}`,
      );
};

/** The column definition of a column model; `charsets` checks its pair. */
export const columnSyntax = (
  column: DatabaseColumn,
  charsets: CharsetRules = mysqlCharsetRules,
): Effect.Effect<ColumnDefinition, EncodeError> =>
  Effect.gen(function* () {
    if (
      !isRecord(column) ||
      typeof column.name !== "string" ||
      column.key !== foldKey(column.name)
    ) {
      return yield* refuse("Database model contains a column key that is not its folded name");
    }
    const type = fromDataType(column.dataType);
    if (Result.isFailure(type)) {
      return yield* refuse(`Column ${column.name}: ${type.failure.message}`);
    }
    const { charset, collation } = type.success;
    if (
      (charset !== undefined || collation !== undefined) &&
      !charsets.isCanonicalPair(charset, collation)
    ) {
      return yield* refuse(
        `Column ${column.name} has an unsupported charset or collation: both are needed, canonical and consistent`,
      );
    }
    if (!Array.isArray(column.constraints)) {
      return yield* refuse(`Column ${column.name} has malformed constraints`);
    }
    const attributes = yield* Effect.forEach(column.constraints, (item) =>
      columnAttributeSyntax(column.name, item),
    );
    return { _tag: "ColumnDefinition" as const, attributes, name: column.name, type: type.success };
  });

/**
 * The `CREATE TABLE` of a table model, qualified by its database when it has one, with both
 * `CHARACTER SET` and `COLLATE` when the model has them. A catalog, an undeclared database,
 * unknown options or values the subset cannot write fail with `EncodeError`. `charsets` checks
 * the charset pairs, MySQL's table by default; `indexTypes` are the index types the profile writes.
 */
export const tableSyntax = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
  charsets: CharsetRules = mysqlCharsetRules,
  indexTypes: readonly IndexType[] = [],
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(table) && isRecord(table.identity) ? table.identity : undefined;
    if (
      identity === undefined ||
      identity.catalog !== undefined ||
      (identity.schema !== undefined && typeof identity.schema !== "string") ||
      identity.name !== table.name ||
      typeof table.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a table identity unsupported by the subset: no catalog, an optional database and a name equal to the table name",
      );
    }
    const label = relationLabel(identity);
    if (identity.schema !== undefined && !declared.has(identity.schema)) {
      return yield* refuse(
        `Table ${label} is in database ${identity.schema}, which the model does not declare`,
      );
    }
    const pair = yield* optionsPair(`Table ${label}`, table.options, charsets);
    if (!Array.isArray(table.columns) || !Array.isArray(table.constraints)) {
      return yield* refuse(`Table ${label} has malformed columns or constraints`);
    }
    if (table.indexes !== undefined && !Array.isArray(table.indexes)) {
      return yield* refuse(`Table ${label} has malformed indexes`);
    }
    const columns = yield* Effect.forEach(table.columns, (column) =>
      columnSyntax(column, charsets),
    );
    const constraints = yield* Effect.forEach(table.constraints, (item) =>
      tableConstraintSyntax(label, item),
    );
    const primary = constraints.filter((item) => item._tag === "PrimaryKey");
    const indexes = yield* Effect.forEach(table.indexes ?? [], (index) =>
      indexSyntax(label, index, indexTypes),
    );
    const options: TableOption[] =
      pair === undefined
        ? []
        : [
            { _tag: "CharacterSet", charset: pair.charset },
            { _tag: "Collate", collation: pair.collation },
          ];
    return {
      _tag: "CreateTable" as const,
      ...(identity.schema === undefined ? {} : { database: identity.schema }),
      elements: [
        ...columns,
        ...primary,
        ...indexes,
        ...constraints.filter((item) => item._tag !== "PrimaryKey"),
      ],
      ifNotExists: false,
      name: table.name,
      options,
    };
  });
