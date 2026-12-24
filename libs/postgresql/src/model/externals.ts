import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { functionKey, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseEnum,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { CreateFunction } from "../codecs/create-function.ts";
import type {
  DeclareExternalDatabase,
  DeclareExternalForeignDataWrapper,
  DeclareExternalFunction,
  DeclareExternalPublication,
  DeclareExternalRole,
  DeclareExternalServer,
  DeclareExternalTable,
  DeclareExternalTablespace,
  DeclareExternalType,
  ExternalTableElement,
} from "../codecs/declare-external.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { columnTypeMessage, fromDataType, toDataType } from "./data-type.ts";
import { externalEnumStatements, orderEnums } from "./enums.ts";
import { functionModel, isSpecialType, typeSyntax } from "./functions.ts";
import { maxNameBytes, nameTooLong, relationIdentity } from "./identity.ts";

/*
 * External objects of ADR 0024 Decisions 2 and 3: the model of `DECLARE EXTERNAL TABLE` and
 * `DECLARE EXTERNAL FUNCTION`, and the statements that write it back. An external table has empty
 * options, no indexes, only `NotNull` column constraints and unnamed `PrimaryKey` and `Unique`
 * table constraints, the primary key first. An external function's definition has only `returns`
 * and `volatility`.
 */

/** A problem of a declaration; `code` is the diagnostic code. */
export interface ExternalProblem {
  readonly code: string;
  readonly column?: string;
  readonly message: string;
}

const longNames = (
  label: string,
  names: readonly (string | undefined)[],
): readonly ExternalProblem[] =>
  [...new Set(names)].flatMap((name) =>
    name !== undefined && nameTooLong(name)
      ? [
          {
            code: "NameTooLong",
            message: `Name ${JSON.stringify(name)} in ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          },
        ]
      : [],
  );

const primaryKeyFirst = (constraints: readonly Constraint[]): readonly Constraint[] =>
  constraints.toSorted(
    (left, right) => Number(right?.kind === "PrimaryKey") - Number(left?.kind === "PrimaryKey"),
  );

/** The model of an external table declaration, with the diagnostics of its names and types. */
export const externalTableModel = (
  statement: DeclareExternalTable,
): { readonly problems: readonly ExternalProblem[]; readonly table: DatabaseTable } => {
  const identity = relationIdentity(statement.schema, statement.name);
  const columns: DatabaseColumn[] = [];
  const constraints: Constraint[] = [];
  const typeProblems: ExternalProblem[] = [];
  const written: string[] = [];
  const key = (kind: "PrimaryKey" | "Unique", names: readonly string[]) =>
    constraints.push({ kind, properties: { columns: [...names] } });
  for (const element of statement.elements) {
    if (element._tag !== "Column") {
      written.push(...element.columns);
      key(element._tag, element.columns);
      continue;
    }
    written.push(element.name);
    const dataType = toDataType(element.type);
    if (Result.isFailure(dataType)) {
      typeProblems.push({
        code: "InvalidDataType",
        column: element.name,
        message: columnTypeMessage(element.name, dataType.failure),
      });
    }
    columns.push({
      constraints: element.notNull === true ? [{ kind: "NotNull", properties: {} }] : [],
      dataType: Result.isSuccess(dataType) ? dataType.success : null,
      key: element.name,
      name: element.name,
    });
    if (element.key !== undefined) {
      key(element.key === "PRIMARY KEY" ? "PrimaryKey" : "Unique", [element.name]);
    }
  }
  const label = `external table ${identity.schema}.${identity.name}`;
  return {
    problems: [
      ...longNames(label, [statement.schema, statement.name, ...written]),
      ...typeProblems,
    ],
    table: {
      columns,
      constraints: primaryKeyFirst(constraints),
      identity,
      name: identity.name,
      options: {},
    },
  };
};

/** The model of an external function declaration, with the diagnostics of its names and types. */
export const externalFunctionModel = (
  statement: DeclareExternalFunction,
): { readonly function: DatabaseFunction; readonly problems: readonly ExternalProblem[] } => {
  // Types and results are modelled as those of `CREATE FUNCTION` with the same clauses.
  const created: CreateFunction = {
    _tag: "CreateFunction",
    arguments: statement.arguments.map((argument) => ({ type: argument.type })),
    name: statement.name,
    options:
      statement.volatility === undefined
        ? []
        : [{ _tag: "Volatility", value: statement.volatility }],
    orReplace: false,
    returns: statement.returns,
    ...(statement.schema === undefined ? {} : { schema: statement.schema }),
  };
  const { function: fn, problems } = functionModel(created);
  const volatility = fn.definition["volatility"];
  const label = `external function ${fn.identity.schema}.${fn.name}`;
  return {
    function: {
      ...fn,
      definition: {
        returns: fn.definition["returns"]!,
        ...(volatility === undefined ? {} : { volatility }),
      },
    },
    problems: [
      ...longNames(label, [
        statement.schema,
        statement.name,
        ...statement.arguments.map((argument) => argument.name),
      ]),
      ...problems.map((problem) => ({
        code: problem.code,
        message: `External function ${fn.identity.schema}.${fn.name}: ${problem.message}`,
      })),
    ],
  };
};

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const identityOf = (
  kind: "function" | "table",
  object: DatabaseFunction | DatabaseTable,
): Effect.Effect<{ readonly name: string; readonly schema: string }, EncodeError> => {
  const identity: unknown = isRecord(object) ? object.identity : undefined;
  return isRecord(identity) &&
    identity["catalog"] === undefined &&
    typeof identity["schema"] === "string" &&
    typeof object.name === "string" &&
    identity["name"] === object.name
    ? Effect.succeed({ name: object.name, schema: identity["schema"] })
    : refuse(
        `Database model contains an external ${kind} identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the ${kind} name`,
      );
};

const tableDeclaration = (table: DatabaseTable): Effect.Effect<DeclareExternalTable, EncodeError> =>
  Effect.gen(function* () {
    const { name, schema } = yield* identityOf("table", table);
    const label = `External table ${schema}.${name}`;
    if (!isRecord(table.options) || Object.keys(table.options).length) {
      return yield* refuse(`${label} has options, which a declaration cannot carry`);
    }
    if (table.indexes !== undefined && (!Array.isArray(table.indexes) || table.indexes.length)) {
      return yield* refuse(`${label} has indexes, which a declaration cannot carry`);
    }
    if (!Array.isArray(table.columns) || !Array.isArray(table.constraints)) {
      return yield* refuse(`${label} has malformed columns or constraints`);
    }
    const elements: ExternalTableElement[] = [];
    for (const column of table.columns as readonly DatabaseColumn[]) {
      if (!isRecord(column) || column.key !== column.name || typeof column.name !== "string") {
        return yield* refuse(`${label} has a column key that differs from its name`);
      }
      const constraints = Array.isArray(column.constraints) ? column.constraints : [];
      if (
        constraints.length > 1 ||
        constraints.some(
          (item) => item?.kind !== "NotNull" || Object.keys(item.properties ?? {}).length,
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
      elements.push({
        _tag: "Column",
        name: column.name,
        ...(constraints.length ? { notNull: true as const } : {}),
        type: type.success as TypeName,
      });
    }
    for (const item of primaryKeyFirst(table.constraints)) {
      const properties: unknown = item?.properties;
      const columns = isRecord(properties) ? properties["columns"] : undefined;
      if (
        (item?.kind !== "PrimaryKey" && item?.kind !== "Unique") ||
        Object.keys(item.properties).length !== 1 ||
        !Array.isArray(columns) ||
        !columns.length ||
        !columns.every((column) => typeof column === "string")
      ) {
        return yield* refuse(`${label} can only have unnamed PRIMARY KEY and UNIQUE constraints`);
      }
      elements.push({ _tag: item.kind, columns: columns as string[] });
    }
    return { _tag: "DeclareExternalTable", elements, name, schema };
  });

const functionDeclaration = (
  fn: DatabaseFunction,
): Effect.Effect<DeclareExternalFunction, EncodeError> =>
  Effect.gen(function* () {
    const { name, schema } = yield* identityOf("function", fn);
    const label = `External function ${schema}.${name}`;
    const definition: unknown = fn.definition;
    if (
      !isRecord(definition) ||
      Object.keys(definition).some((key) => key !== "returns" && key !== "volatility")
    ) {
      return yield* refuse(`${label} can only define its result and volatility`);
    }
    const volatility = definition["volatility"];
    if (volatility !== undefined && volatility !== "immutable" && volatility !== "stable") {
      return yield* refuse(`${label} has an unsupported volatility`);
    }
    if (!Array.isArray(fn.signature)) {
      return yield* refuse(`${label} has a malformed signature`);
    }
    const parameters: { readonly type: TypeName }[] = [];
    for (const value of fn.signature as readonly SchemaValue[]) {
      const type = typeSyntax(value);
      if (type === undefined || isSpecialType(type)) {
        return yield* refuse(`${label} has an argument with an unsupported type`);
      }
      parameters.push({ type: type as TypeName });
    }
    const returns = definition["returns"];
    const result = isRecord(returns) ? typeSyntax(returns["type"]) : undefined;
    if (
      !isRecord(returns) ||
      result === undefined ||
      (returns["setOf"] !== undefined && returns["setOf"] !== true)
    ) {
      return yield* refuse(`${label} has a malformed result`);
    }
    return {
      _tag: "DeclareExternalFunction",
      arguments: parameters,
      name,
      returns: { kind: returns["setOf"] === true ? "setof" : "type", type: result },
      schema,
      ...(volatility === undefined
        ? {}
        : { volatility: volatility === "stable" ? "STABLE" : "IMMUTABLE" }),
    };
  });

/**
 * The externals in canonical order: enums, tables, then functions, each by key and with keys
 * ordered.
 */
export const orderExternals = (
  externals: DatabaseExternals | undefined,
): {
  readonly enums: readonly DatabaseEnum[];
  readonly functions: readonly DatabaseFunction[];
  readonly tables: readonly DatabaseTable[];
} => ({
  enums: orderEnums(externals?.enums ?? []),
  functions: (externals?.functions ?? []).toSorted((left, right) =>
    compareCodePoints(functionKey(left), functionKey(right)),
  ),
  tables: (externals?.tables ?? [])
    .toSorted((left, right) => compareCodePoints(tableKey(left.identity), tableKey(right.identity)))
    .map((table) =>
      Array.isArray(table.constraints)
        ? { ...table, constraints: primaryKeyFirst(table.constraints) }
        : table,
    ),
});

/**
 * The `DECLARE EXTERNAL` statements of a model, including a JSON-restored one, in canonical order.
 * Content that a declaration cannot carry fails with `EncodeError`.
 */
export const externalStatements = (
  model: DatabaseSchema,
): Effect.Effect<
  readonly (
    | DeclareExternalForeignDataWrapper
    | DeclareExternalFunction
    | DeclareExternalDatabase
    | DeclareExternalPublication
    | DeclareExternalRole
    | DeclareExternalServer
    | DeclareExternalTable
    | DeclareExternalTablespace
    | DeclareExternalType
  )[],
  EncodeError
> =>
  Effect.gen(function* () {
    const externals: unknown = model.externals;
    if (
      externals !== undefined &&
      (!isRecord(externals) ||
        [
          "databases",
          "enums",
          "foreignData",
          "functions",
          "publications",
          "roles",
          "tables",
          "tablespaces",
        ].some(
          (key) =>
            externals[key] !== undefined &&
            !(Array.isArray(externals[key]) && (externals[key] as unknown[]).every(isRecord)),
        ))
    ) {
      return yield* refuse("Database model contains malformed externals");
    }
    // Wrappers, then servers, then publications, each by name (ADR 0073 Decision 17.2).
    const named: (
      | DeclareExternalForeignDataWrapper
      | DeclareExternalDatabase
      | DeclareExternalPublication
      | DeclareExternalRole
      | DeclareExternalServer
      | DeclareExternalTablespace
    )[] = [];
    const foreign = model.externals?.foreignData ?? [];
    for (const [kind, tag] of [
      ["foreignDataWrapper", "DeclareExternalForeignDataWrapper"],
      ["server", "DeclareExternalServer"],
    ] as const) {
      for (const name of foreign
        .filter((item) => item.kind === kind)
        .map((item) => item.name)
        .toSorted(compareCodePoints)) {
        if (typeof name !== "string") {
          return yield* refuse("Database model contains a malformed external wrapper or server");
        }
        named.push({ _tag: tag, name });
      }
    }
    if (foreign.some((item) => item.kind !== "foreignDataWrapper" && item.kind !== "server")) {
      return yield* refuse("Database model contains an external of an unknown foreign data kind");
    }
    for (const name of (model.externals?.publications ?? [])
      .map((item) => item.name)
      .toSorted(compareCodePoints)) {
      if (typeof name !== "string") {
        return yield* refuse("Database model contains a malformed external publication");
      }
      named.push({ _tag: "DeclareExternalPublication", name });
    }
    // Then roles, databases and tablespaces, each by name (ADR 0074 Decisions 3.1, 8.1, 8.2).
    for (const [list, tag, noun] of [
      [model.externals?.roles, "DeclareExternalRole", "role"],
      [model.externals?.databases, "DeclareExternalDatabase", "database"],
      [model.externals?.tablespaces, "DeclareExternalTablespace", "tablespace"],
    ] as const) {
      for (const name of (list ?? []).map((item) => item.name).toSorted(compareCodePoints)) {
        if (typeof name !== "string") {
          return yield* refuse(`Database model contains a malformed external ${noun}`);
        }
        named.push({ _tag: tag, name });
      }
    }
    for (const table of model.externals?.tables ?? []) {
      yield* identityOf("table", table);
    }
    for (const fn of model.externals?.functions ?? []) {
      yield* identityOf("function", fn);
    }
    const ordered = orderExternals(model.externals);
    return [
      ...(yield* externalEnumStatements(model.externals?.enums ?? [])),
      ...(yield* Effect.forEach(ordered.tables, tableDeclaration)),
      ...(yield* Effect.forEach(ordered.functions, functionDeclaration)),
      ...named,
    ];
  });
