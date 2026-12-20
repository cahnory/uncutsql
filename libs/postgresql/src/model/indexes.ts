import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseIndex, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { indexMethods, isIndexMethod } from "../codecs/create-index.ts";
import type {
  CreateIndex,
  IndexMethod,
  IndexTerm,
  NamedCreateIndex,
} from "../codecs/create-index.ts";
import type { StorageParameter } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { unresolvedNames } from "./column-uses.ts";
import { dataTypeLabel, isEnumDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { accessMethodExtension, extensionOperatorClass } from "./extensions/catalog.ts";
import { defaultNamespace } from "./identity.ts";
import {
  declaredClassAccepts,
  findDeclaredClass,
  isDefaultOperatorClass,
  isOperatorClassOf,
  operatorClassNames,
} from "./operator-classes.ts";
import type { ClassScope } from "./operator-classes.ts";
import { systemColumns } from "./scopes.ts";
import {
  indexStorageParameters,
  opclassParameterTexts,
  textParameters,
} from "./storage-parameters.ts";
import { defaultTablespace, parametersOption, tablespaceOption } from "./table-options.ts";

/*
 * Indexes of ADR 0003 Decision 5. `key` is the index name, already folded by the decoder; terms
 * and `where` are semantic values. Expressions are their AST values, which hold no source
 * positions. Defaults are omitted so that equivalent spellings give equal models: `ASC`, and the
 * nulls ordering that matches the direction (`NULLS LAST` for ascending, `NULLS FIRST` for
 * descending). `where` is `null` without a predicate.
 */

type Properties = { [key: string]: SchemaValue };

const value = (item: unknown): SchemaValue => item as SchemaValue;

/** The type of a column of the index's table, `undefined` when the table has no such column. */
export type ColumnTypes = (column: string) => DataType | undefined;

/** The column a term indexes, through top-level unqualified `COLLATE`s, as PostgreSQL reads it. */
export const termColumn = (expression: Expression): string | undefined => {
  let current = expression;
  while (current._tag === "CollateExpression" && current.schema === undefined) {
    current = current.expression;
  }
  return current._tag === "ColumnReference" && current.table === undefined
    ? current.column
    : undefined;
};

/**
 * Whether the written operator class of `term` is the one PostgreSQL picks without it, so that
 * the model omits it (ADR 0020 Decision 3). A column of unknown type keeps its class.
 */
const defaultClass = (
  method: string,
  term: IndexTerm,
  columnTypes: ColumnTypes,
  declared: ClassScope | undefined,
): boolean => {
  // A class with parameters stays, so that the parameters can be written back.
  if (term.opclass === undefined || term.opclassParameters !== undefined) {
    return false;
  }
  const { name, schema } = term.opclass;
  const column = termColumn(term.expression);
  if (column === undefined) {
    return isDefaultOperatorClass(method, name, undefined, declared, schema);
  }
  const type = columnTypes(column);
  return type !== undefined && isDefaultOperatorClass(method, name, type, declared, schema);
};

/**
 * Whether a class qualifier is kept in the model: only an extension schema other than `public`.
 * `pg_catalog` classes and classes in `public` are written unqualified.
 */
const isStoredSchema = (schema: string | undefined): boolean =>
  schema !== undefined && schema !== "pg_catalog" && schema !== defaultNamespace;

/** The semantic value of one index term of an index of `method`. */
export const indexTermModel = (
  method: string,
  term: IndexTerm,
  columnTypes: ColumnTypes,
  declared?: ClassScope,
): SchemaValue => {
  const descending = term.order === "DESC";
  const nulls = term.nulls ?? (descending ? "FIRST" : "LAST");
  const properties: Properties = {
    ...(term.collation === undefined ? {} : { collation: term.collation }),
    ...(term.collationSchema === undefined ? {} : { collationSchema: term.collationSchema }),
    expression: value(term.expression),
    ...(nulls === (descending ? "FIRST" : "LAST") ? {} : { nulls }),
    ...(term.opclass === undefined || defaultClass(method, term, columnTypes, declared)
      ? {}
      : {
          opclass: term.opclass.name,
          ...(isStoredSchema(term.opclass.schema) ? { opclassSchema: term.opclass.schema } : {}),
        }),
    // Texts as `pg_attribute.attoptions` stores them, as written and not checked (ADR 0056 Decision 3.3).
    ...(term.opclassParameters === undefined
      ? {}
      : { opclassParameters: [...opclassParameterTexts(term.opclassParameters)] }),
    ...(descending ? { order: "DESC" } : {}),
  };
  return properties;
};

/** The index option that holds a non-default access method (ADR 0020 Decision 2). */
export const methodOption = "postgresql:method";

/** The index option that holds the `INCLUDE` columns in written order (ADR 0020 Decision 4). */
export const includeOption = "postgresql:include";

/**
 * The index option of `NULLS NOT DISTINCT` (ADR 0056 Decision 2): `true`, absent for the default
 * `NULLS DISTINCT`.
 */
export const nullsNotDistinctOption = "postgresql:nullsNotDistinct";

/**
 * The index option of the statistics targets of expression columns (ADR 0056 Decision 2): a list
 * of `{ column, target }` sorted by column number, absent when none is set. `ALTER INDEX` sets it;
 * `fromDatabaseSchema` writes it with `ALTER INDEX`, after the index.
 */
export const statisticsOption = "postgresql:statistics";

/**
 * The index option of the extensions the index depends on (`ALTER INDEX … DEPENDS ON EXTENSION`):
 * sorted names, absent when none. A key's index holds them as the constraint's `dependsOn`.
 */
export const dependsOnOption = "postgresql:dependsOn";

/**
 * The index option of a partition's index that is attached to an index of the partitioned parent
 * (ADR 0056 Decision 5.7): `{ name, schema }` of the parent index, absent when not attached. The
 * parent's completeness (`indisvalid`) is derived from it, never stored.
 */
export const attachedToOption = "postgresql:attachedTo";

/** The index without the options that `ALTER INDEX` sets: statistics targets and dependencies. */
export const withoutAlterOptions = (index: DatabaseIndex): DatabaseIndex => {
  const options = index?.options;
  if (
    !isRecord(options) ||
    (options[statisticsOption] === undefined && options[dependsOnOption] === undefined)
  ) {
    return index;
  }
  const { [dependsOnOption]: _depends, [statisticsOption]: _statistics, ...rest } = options;
  const { options: _options, ...bare } = index;
  return Object.keys(rest).length === 0 ? bare : { ...bare, options: rest };
};

/**
 * The index option of the `CONCURRENTLY` opt-in, whose only value is `true` (ADR 0030 Decision 1).
 * It is a migration option, not live state: canonical models omit it.
 */
export const concurrentlyOption = "postgresql:concurrently";

/**
 * What each built-in access method allows, from `pg_indexam_has_property` on PostgreSQL 18.7
 * (`can_include`, `can_unique`, `can_multi_col`, `can_order`; see docs/postgresql-adoption.md,
 * PGA-08-3 and PGA-08-7).
 */
export const methodCapabilities: Readonly<
  Record<
    IndexMethod,
    {
      readonly include: boolean;
      readonly multiColumn: boolean;
      readonly ordered: boolean;
      readonly unique: boolean;
    }
  >
> = {
  brin: { include: false, multiColumn: true, ordered: false, unique: false },
  btree: { include: true, multiColumn: true, ordered: true, unique: true },
  gin: { include: false, multiColumn: true, ordered: false, unique: false },
  gist: { include: true, multiColumn: true, ordered: false, unique: false },
  hash: { include: false, multiColumn: false, ordered: false, unique: false },
  spgist: { include: true, multiColumn: false, ordered: false, unique: false },
};

/**
 * The combinations of `statement` that its access method forbids, as PostgreSQL would refuse them
 * when the migration runs: `UNIQUE`, several terms, a written `ASC`, `DESC` or `NULLS`, or
 * `INCLUDE`; and a built-in `enum_ops` on a column that is not of an enum type. The capabilities of
 * extension methods are not checked, and extension operator classes are checked by
 * `indexExtensionProblems`. The types of expression terms are not inferred.
 */
export const methodViolations = (
  statement: CreateIndex,
  columnTypes: ColumnTypes,
  like?: IndexMethod,
  declared?: ClassScope,
): readonly string[] => {
  const method = statement.method ?? "btree";
  const capable = like ?? method;
  const allowed = isIndexMethod(capable)
    ? methodCapabilities[capable]
    : { include: true, multiColumn: true, ordered: true, unique: true };
  return [
    ...(statement.unique && !allowed.unique ? ["unique indexes"] : []),
    ...(statement.terms.length > 1 && !allowed.multiColumn ? ["multicolumn indexes"] : []),
    ...(statement.include !== undefined && !allowed.include ? ["included columns"] : []),
    ...(!allowed.ordered &&
    statement.terms.some((term) => term.order !== undefined || term.nulls !== undefined)
      ? ["ASC, DESC and NULLS options"]
      : []),
  ]
    .map((what) => `access method ${method} does not support ${what}`)
    .concat(
      statement.terms.flatMap(({ opclass }) =>
        opclass === undefined ||
        isOperatorClassOf(method, opclass.name) ||
        !operatorClassNames.has(opclass.name) ||
        extensionOperatorClass(method, opclass.name) !== undefined ||
        findDeclaredClass(declared, method, opclass) !== undefined ||
        (opclass.schema !== undefined && opclass.schema !== "pg_catalog")
          ? []
          : [`operator class ${opclass.name} does not exist for access method ${method}`],
      ),
      statement.terms.flatMap((term) => {
        const column = termColumn(term.expression);
        const type = column === undefined ? undefined : columnTypes(column);
        return term.opclass?.name === "enum_ops" &&
          (term.opclass.schema ?? "pg_catalog") === "pg_catalog" &&
          isOperatorClassOf(method, "enum_ops") &&
          type &&
          !(isEnumDataType(type) && type.dimensions === undefined)
          ? [`operator class enum_ops does not accept data type ${dataTypeLabel(type)}`]
          : [];
      }),
      statement.terms.flatMap((term) => {
        // A declared class takes the types its input is, or is binary coercible to.
        const column = termColumn(term.expression);
        const type = column === undefined ? undefined : columnTypes(column);
        const own =
          term.opclass === undefined ||
          (term.opclass.schema === undefined && isOperatorClassOf(method, term.opclass.name))
            ? undefined
            : findDeclaredClass(declared, method, term.opclass);
        return term.opclass !== undefined &&
          own !== undefined &&
          type !== undefined &&
          !declaredClassAccepts(declared, own, type)
          ? [
              `operator class "${term.opclass.name}" does not accept data type ${dataTypeLabel(type)}`,
            ]
          : [];
      }),
    );
};

/**
 * The columns that the terms, predicate and `INCLUDE` of `statement` name and `table`, which
 * `target` names, does not have. System columns, which PostgreSQL refuses for another reason, and
 * qualifiers that name another table are not reported.
 */
export const undeclaredIndexColumns = (
  statement: CreateIndex,
  target: TableIdentity,
  columns: readonly string[] | undefined,
): readonly string[] => {
  if (columns === undefined) {
    return [];
  }
  const read = unresolvedNames(
    [statement.terms.map((term) => term.expression), statement.where],
    () => true,
    () => undefined,
    {
      entries: [{ columns, name: target.name, relation: tableKey(target), schema: target.schema! }],
    },
  ).flatMap(({ column }) => (column === undefined || columns.includes(column) ? [] : [column]));
  const included = (statement.include ?? []).filter(
    (column) => !columns.includes(column) && !systemColumns.has(column),
  );
  return [...new Set([...read, ...included])];
};

/**
 * The model of a `CREATE INDEX` statement, attached to its table by the caller. `USING btree` and
 * no `USING` give the same model: btree is the default and is never stored. A written operator
 * class that PostgreSQL would pick anyway is omitted; `columnTypes` gives the types of the
 * table's columns for that rule. `INCLUDE` columns are kept in written order as `includeOption`.
 */
export const indexModel = (
  statement: NamedCreateIndex,
  columnTypes: ColumnTypes,
  like?: IndexMethod,
  declared?: ClassScope,
): DatabaseIndex => {
  // The caller refuses a bad list (`indexParameterRefusal`) before modelling the index.
  const checked =
    statement.parameters === undefined
      ? { parameters: [] }
      : indexStorageParameters(statement.method ?? "btree", statement.parameters, like);
  const parameters = "parameters" in checked ? checked.parameters : [];
  const options: Properties = {
    ...(statement.concurrently === true ? { [concurrentlyOption]: true } : {}),
    ...(statement.include === undefined || statement.include.length === 0
      ? {}
      : { [includeOption]: [...statement.include] }),
    ...(statement.method === undefined || statement.method === "btree"
      ? {}
      : { [methodOption]: statement.method }),
    // `NULLS DISTINCT` is the default and is never stored.
    ...(statement.nulls === "NOT DISTINCT" ? { [nullsNotDistinctOption]: true } : {}),
    ...(parameters.length === 0 ? {} : { [parametersOption]: [...parameters] }),
    // `pg_default` is the default and is never stored (ADR 0056 Decision 3.2).
    ...(statement.tablespace === undefined || statement.tablespace === defaultTablespace
      ? {}
      : { [tablespaceOption]: statement.tablespace }),
  };
  return {
    key: statement.name,
    name: statement.name,
    ...(Object.keys(options).length === 0 ? {} : { options }),
    terms: statement.terms.map((term) =>
      indexTermModel(statement.method ?? "btree", term, columnTypes, declared),
    ),
    unique: statement.unique,
    where: statement.where === undefined ? null : value(statement.where),
  };
};

/**
 * PostgreSQL's refusal of the `WITH (…)` list of `statement`, or `undefined` when it holds
 * (SQLSTATE 22023). A list of an extension access method is not checked.
 */
export const indexParameterRefusal = (
  statement: CreateIndex,
  like?: IndexMethod,
): string | undefined => {
  const checked =
    statement.parameters === undefined
      ? undefined
      : indexStorageParameters(statement.method ?? "btree", statement.parameters, like);
  return checked !== undefined && "refusal" in checked ? checked.refusal : undefined;
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const termKeys = new Set([
  "collation",
  "collationSchema",
  "expression",
  "nulls",
  "opclass",
  "opclassParameters",
  "opclassSchema",
  "order",
]);

/**
 * Whether a model class (`opclass`, `opclassSchema`) is one an index of `method` can hold: any
 * name, as a declared class or one an unlisted extension provides may be (ADR 0073 Decision 4.3);
 * the schema is stored only when it is not `public` or `pg_catalog`.
 */
const isModelClass = (_method: string, name: unknown, schema: unknown): boolean => {
  if (name === undefined) {
    return schema === undefined;
  }
  return (
    typeof name === "string" &&
    name !== "" &&
    (schema === undefined || (typeof schema === "string" && isStoredSchema(schema)))
  );
};

export const indexTermSyntax = (
  label: string,
  method: string,
  term: SchemaValue,
): Effect.Effect<IndexTerm, EncodeError> => {
  if (
    !isRecord(term) ||
    Object.keys(term).some((key) => !termKeys.has(key)) ||
    !isRecord(term["expression"]) ||
    (term["collation"] !== undefined && typeof term["collation"] !== "string") ||
    (term["collationSchema"] !== undefined &&
      (term["collation"] === undefined || typeof term["collationSchema"] !== "string")) ||
    (term["order"] !== undefined && term["order"] !== "DESC") ||
    (term["nulls"] !== undefined && term["nulls"] !== "FIRST" && term["nulls"] !== "LAST") ||
    !isModelClass(method, term["opclass"], term["opclassSchema"]) ||
    (term["opclassParameters"] !== undefined &&
      (term["opclass"] === undefined || textParameters(term["opclassParameters"]) === undefined))
  ) {
    return refuse(`${label} has an index term unsupported by PostgreSQL`);
  }
  const opclassParameters = textParameters(term["opclassParameters"]);
  return Effect.succeed({
    ...(term["collation"] === undefined ? {} : { collation: term["collation"] as string }),
    ...(term["collationSchema"] === undefined
      ? {}
      : { collationSchema: term["collationSchema"] as string }),
    expression: term["expression"] as unknown as Expression,
    ...(term["nulls"] === undefined ? {} : { nulls: term["nulls"] as "FIRST" | "LAST" }),
    ...(term["opclass"] === undefined
      ? {}
      : {
          opclass: {
            name: term["opclass"] as string,
            ...(term["opclassSchema"] === undefined
              ? {}
              : { schema: term["opclassSchema"] as string }),
          },
        }),
    ...(opclassParameters === undefined ? {} : { opclassParameters }),
    ...(term["order"] === undefined ? {} : { order: "DESC" as const }),
  });
};

/**
 * The `CREATE INDEX` statement of an index of table `schema.table`. Unsupported values fail with
 * `EncodeError`; the caller checks that the written statements map back to the model.
 */
export const indexSyntax = (
  index: DatabaseIndex,
  schema: string,
  table: string,
): Effect.Effect<NamedCreateIndex, EncodeError> =>
  Effect.gen(function* () {
    const label = `Index ${schema}.${String(index?.name)}`;
    if (
      !isRecord(index) ||
      typeof index.name !== "string" ||
      index.key !== index.name ||
      typeof index.unique !== "boolean" ||
      !Array.isArray(index.terms) ||
      (index.where !== null && !isRecord(index.where))
    ) {
      return yield* refuse(
        `${label} is unsupported by PostgreSQL: it needs a key equal to its name, a unique flag, terms and a where value`,
      );
    }
    const options: unknown = index.options;
    let method: string | undefined;
    let include: readonly string[] | undefined;
    let concurrently = false;
    let nulls: "NOT DISTINCT" | undefined;
    let parameters: readonly StorageParameter[] | undefined;
    let tablespace: string | undefined;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`Index ${index.name} of ${schema}.${table} has malformed options`);
      }
      const [option] = Object.keys(options)
        .filter(
          (key) =>
            // The attachment is how a statement builds the indexes, written by the caller.
            key !== attachedToOption &&
            key !== methodOption &&
            key !== includeOption &&
            key !== concurrentlyOption &&
            key !== nullsNotDistinctOption &&
            key !== parametersOption &&
            key !== tablespaceOption,
        )
        .sort(compareCodePoints);
      if (option !== undefined) {
        return yield* refuse(
          `Index ${index.name} of ${schema}.${table} has option ${option}, which PostgreSQL cannot write`,
        );
      }
      const optIn = options[concurrentlyOption];
      if (optIn !== undefined) {
        // An absent key means no opt-in, so `false` is never stored.
        if (optIn !== true) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${concurrentlyOption} ${JSON.stringify(optIn)}, whose only value is true`,
          );
        }
        concurrently = true;
      }
      const notDistinct = options[nullsNotDistinctOption];
      if (notDistinct !== undefined) {
        // An absent key means NULLS DISTINCT, so `false` is never stored.
        if (notDistinct !== true) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${nullsNotDistinctOption} ${JSON.stringify(notDistinct)}, whose only value is true`,
          );
        }
        nulls = "NOT DISTINCT";
      }
      const stored = options[parametersOption];
      if (stored !== undefined) {
        parameters = textParameters(stored);
        if (parameters === undefined) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${parametersOption} ${JSON.stringify(stored)}, which is not a non-empty list of name=value texts`,
          );
        }
      }
      const space = options[tablespaceOption];
      if (space !== undefined) {
        // `pg_default` is never stored, so that equal indexes have equal models.
        if (typeof space !== "string" || space === "" || space === defaultTablespace) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${tablespaceOption} ${JSON.stringify(space)}, which is not the name of a tablespace other than ${defaultTablespace}`,
          );
        }
        tablespace = space;
      }
      const written = options[methodOption];
      if (written !== undefined) {
        // btree is the default and is never stored, so that equal indexes have equal models.
        if (
          typeof written !== "string" ||
          written === "btree" ||
          !(isIndexMethod(written) || accessMethodExtension(written) !== undefined)
        ) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${methodOption} ${JSON.stringify(written)}, which is not a non-default built-in access method (${indexMethods.filter((name) => name !== "btree").join(", ")}) or an extension one`,
          );
        }
        method = written;
      }
      const included = options[includeOption];
      if (included !== undefined) {
        // An empty list is never stored, so that equal indexes have equal models.
        if (
          !Array.isArray(included) ||
          included.length === 0 ||
          included.some((column) => typeof column !== "string" || column === "")
        ) {
          return yield* refuse(
            `Index ${index.name} of ${schema}.${table} has ${includeOption} ${JSON.stringify(included)}, which is not a non-empty list of column names`,
          );
        }
        include = included as readonly string[];
      }
    }
    const terms = yield* Effect.forEach(index.terms, (term) =>
      indexTermSyntax(label, method ?? "btree", term),
    );
    return {
      _tag: "CreateIndex" as const,
      ...(concurrently ? { concurrently: true as const } : {}),
      ifNotExists: false,
      ...(include === undefined ? {} : { include }),
      ...(method === undefined ? {} : { method }),
      name: index.name,
      ...(nulls === undefined ? {} : { nulls }),
      ...(parameters === undefined ? {} : { parameters }),
      schema,
      table,
      ...(tablespace === undefined ? {} : { tablespace }),
      terms,
      unique: index.unique,
      ...(index.where === null ? {} : { where: index.where as unknown as Expression }),
    };
  });
