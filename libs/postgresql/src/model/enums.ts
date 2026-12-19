// Enum types of ADR 0028: their declarations, `ADD VALUE` folding, the resolution of user type
// names, and the statements that write them back.
import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseDomain,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseSchema,
  DatabaseType,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { AlterTypeAddValue, CreateEnumType } from "../codecs/create-type.ts";
import type { DeclareExternalType } from "../codecs/declare-external.ts";
import type { Statement } from "../codecs/schema.ts";
import { isCatalogTypeName, isUserTypeName } from "../codecs/type-name.ts";
import type { UserTypeName } from "../codecs/type-name.ts";
import { fromDataType, toDataType } from "./data-type.ts";
import { extensionType } from "./extensions/catalog.ts";
import {
  defaultNamespace,
  maxNameBytes,
  nameTooLong,
  predefinedNamespaces,
  relationIdentity,
} from "./identity.ts";
import { rangeOfMultirange } from "./range-types.ts";
import { schemaName } from "./schema-elements.ts";

/** A problem of an enum declaration or reference; `code` is the diagnostic code. */
export interface EnumProblem {
  readonly code: string;
  readonly column?: string;
  readonly identity: TableIdentity;
  readonly message: string;
}

const label = ({ name, schema }: TableIdentity): string => `${schema}.${name}`;

const externalHint = "declare objects that another tool owns with DECLARE EXTERNAL";

/** The `NameTooLong` and `InvalidEnumValue` problems of a declaration's names and labels. */
export const spellingProblems = (
  identity: TableIdentity,
  names: readonly (string | undefined)[],
  labels: readonly string[],
): readonly EnumProblem[] => [
  ...names.flatMap((name) =>
    name !== undefined && nameTooLong(name)
      ? [
          {
            code: "NameTooLong",
            identity,
            message: `Name ${JSON.stringify(name)} in type ${label(identity)} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          },
        ]
      : [],
  ),
  ...labels.flatMap((value) =>
    nameTooLong(value)
      ? [
          {
            code: "InvalidEnumValue",
            identity,
            message: `Label ${JSON.stringify(value)} of type ${label(identity)} is longer than ${maxNameBytes} bytes, which PostgreSQL does not accept`,
          },
        ]
      : [],
  ),
];

/** The model of `CREATE TYPE … AS ENUM` or `DECLARE EXTERNAL TYPE`. */
export const enumModel = (
  statement: CreateEnumType | DeclareExternalType,
): { readonly enum: DatabaseEnum; readonly problems: readonly EnumProblem[] } => {
  const identity = relationIdentity(statement.schema, statement.name);
  return {
    enum: { identity, name: identity.name, values: [...statement.labels] },
    problems: spellingProblems(identity, [statement.schema, statement.name], statement.labels),
  };
};

/** The enums a statement can name, and what the diagnostics of an unknown name need. */
export interface EnumScope {
  /** The identities of every enum of the document, managed and external. */
  readonly all: readonly TableIdentity[];
  /** The enums declared before the statement, by table key. */
  readonly declared: ReadonlyMap<string, DatabaseEnum>;
  /** The domains declared before the statement, by table key. */
  readonly domains: ReadonlyMap<string, DatabaseDomain>;
  /** The external enums of the whole document, by table key. */
  readonly external: ReadonlyMap<string, DatabaseEnum>;
  /** The keys of every `CREATE TYPE` of the document. */
  readonly managed: ReadonlySet<string>;
  /** The schemas the document creates, with the predefined ones. */
  readonly namespaces: ReadonlySet<string>;
  /** The keys of the types that an earlier statement dropped or renamed away. */
  readonly removed: Set<string>;
  /** The composite and shell types declared before the statement, by table key. */
  readonly types: ReadonlyMap<string, DatabaseType>;
}

/** The enum scope of a document; `declared` is filled as the statements are read. */
export const enumScope = (
  statements: readonly Statement[],
  declared: ReadonlyMap<string, DatabaseEnum>,
  types: ReadonlyMap<string, DatabaseType>,
  domains: ReadonlyMap<string, DatabaseDomain>,
): EnumScope => {
  const external = new Map<string, DatabaseEnum>();
  const managed = new Set<string>();
  const all: TableIdentity[] = [];
  const namespaces = new Set<string>(predefinedNamespaces);
  for (const statement of statements) {
    if (statement._tag === "CreateSchema") {
      const name = schemaName(statement);
      if (name !== undefined) {
        namespaces.add(name);
      }
    } else if (statement._tag === "AlterSchemaRename") {
      namespaces.add(statement.target);
    } else if (
      statement._tag === "CreateEnumType" ||
      statement._tag === "CreateBaseType" ||
      statement._tag === "CreateCompositeType" ||
      statement._tag === "CreateDomain" ||
      statement._tag === "CreateRangeType" ||
      statement._tag === "CreateShellType"
    ) {
      const identity = relationIdentity(statement.schema, statement.name);
      managed.add(tableKey(identity));
      all.push(identity);
    } else if (statement._tag === "DeclareExternalType") {
      const item = enumModel(statement).enum;
      external.set(tableKey(item.identity), item);
      all.push(item.identity);
    }
  }
  return { all, declared, domains, external, managed, namespaces, removed: new Set(), types };
};

/** Why no enum of that identity can be named here, after `subject`. */
const undeclared = (identity: TableIdentity, subject: string, scope: EnumScope): string => {
  if (scope.removed.has(tableKey(identity))) {
    return `${subject} is not declared: an earlier statement dropped or renamed it`;
  }
  if (scope.managed.has(tableKey(identity))) {
    return `${subject} is declared later; declare a type before the statements that use it`;
  }
  const folded = label(identity).toLowerCase();
  const similar = scope.all.find(
    (other) => tableKey(other) !== tableKey(identity) && label(other).toLowerCase() === folded,
  );
  const missing = `${subject} is not declared: no earlier CREATE TYPE or DECLARE EXTERNAL TYPE declares it`;
  if (similar !== undefined) {
    return `${missing}; ${label(similar)} differs only in case: unquoted names fold to lower case, and quoted names keep theirs`;
  }
  return scope.namespaces.has(identity.schema!) ? missing : `${missing}; ${externalHint}`;
};

/**
 * The statement with every user type name qualified by the schema it resolves to, and an
 * `UndeclaredType` problem for each name that resolves to no enum.
 */
export const resolveUserTypes = <T>(
  statement: T,
  identity: TableIdentity,
  scope: EnumScope,
  onExternal?: (item: DatabaseEnum) => void,
): { readonly problems: readonly EnumProblem[]; readonly statement: T } => {
  const found = new Map<string, EnumProblem>();
  // A function of another language than SQL may name a shell type (PostgreSQL 18 `compute_return_type`
  // and `interpret_function_parameter_list` only notice it); SQL functions refuse it.
  const written = statement as {
    readonly _tag?: string;
    readonly options?: readonly { readonly _tag: string; readonly name?: string }[];
  };
  const onShell =
    written._tag === "DeclareExternalFunction" ||
    (written._tag === "CreateFunction" &&
      (written.options ?? []).some(
        (option) => option._tag === "Language" && option.name !== "sql",
      ));
  const undefinedType = (message: string, column: string | undefined) => {
    found.set(JSON.stringify([message, column ?? null]), {
      code: "UndeclaredType",
      identity,
      message,
      ...(column === undefined ? {} : { column }),
    });
  };
  const check = (type: UserTypeName, column: string | undefined): UserTypeName => {
    const target = relationIdentity(type.schema, type.name);
    const key = tableKey(target);
    const domain = scope.declared.has(key) ? undefined : scope.domains.get(key);
    if (domain !== undefined) {
      return { ...type, kind: "domain" as const, schema: target.schema! };
    }
    // A multirange type resolves to the range type that creates it.
    const own = scope.declared.has(key)
      ? undefined
      : (scope.types.get(key) ?? rangeOfMultirange(scope.types.values(), key));
    if (own !== undefined) {
      // The I/O functions of a base type name its shell type (Decision 5.6), which a declaration
      // of an external function may do; a shell type has no array type.
      if (own.kind === "shell" && onShell && !type.dimensions?.length) {
        return { ...type, kind: "composite" as const, schema: target.schema! };
      }
      if (own.kind === "shell") {
        // PostgreSQL's `typenameType`; a shell type has no array type.
        const spelled = `${target.name}${"[]".repeat(type.dimensions?.length ?? 0)}`;
        const message = type.dimensions?.length
          ? `type ${JSON.stringify(spelled)} does not exist`
          : `type ${JSON.stringify(target.name)} is only a shell`;
        undefinedType(message, column);
        return { ...type, schema: target.schema! };
      }
      return { ...type, kind: "composite" as const, schema: target.schema! };
    }
    const external = scope.declared.has(key) ? undefined : scope.external.get(key);
    if (external !== undefined) {
      onExternal?.(external);
    } else if (!scope.declared.has(key)) {
      undefinedType(undeclared(target, `Type ${label(target)}`, scope), column);
    }
    return { ...type, schema: target.schema! };
  };
  const resolved = mapUserTypes(statement, check);
  return { problems: [...found.values()], statement: resolved };
};

/**
 * The walk over every `UserTypeName` of a statement, as `resolveUserTypes` and the schema
 * dependencies of a document see them: `visit` gets each one with the column it sits in, if any,
 * and its result takes its place.
 */
export const mapUserTypes = <T>(
  statement: T,
  visit: (type: UserTypeName, column: string | undefined) => UserTypeName,
): T => {
  const walk = (value: unknown, column: string | undefined): unknown => {
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, column));
    }
    if (!isRecord(value)) {
      return value;
    }
    if (isUserTypeName(value)) {
      return visit(value, column);
    }
    const { _tag: tag, name } = value;
    const owner =
      (tag === "ColumnDefinition" || tag === "Column") && typeof name === "string" ? name : column;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, owner)]));
  };
  return walk(statement, undefined) as T;
};

/**
 * The managed enum that an `ALTER TYPE` or `DROP TYPE` names, or why there is none. `subject` is
 * the statement as messages write it, and `remedy` what to do instead on an external type.
 */
export const managedEnum = (
  identity: TableIdentity,
  subject: string,
  remedy: string,
  scope: EnumScope,
): { readonly enum: DatabaseEnum } | { readonly problem: EnumProblem } => {
  const key = tableKey(identity);
  const found = scope.declared.get(key);
  if (found !== undefined) {
    return { enum: found };
  }
  if (scope.domains.has(key)) {
    return {
      problem: {
        code: "WrongObjectKind",
        identity,
        message: `${subject}: ${identity.schema === defaultNamespace ? identity.name : label(identity)} is not an enum (it is a domain)`,
      },
    };
  }
  const own = scope.types.get(key);
  if (own !== undefined) {
    // PostgreSQL: `"t" is not an enum` (42809). Renaming and dropping them is `DROP TYPE`'s.
    return {
      problem: {
        code: "WrongObjectKind",
        identity,
        message: `${subject}: ${identity.schema === defaultNamespace ? identity.name : label(identity)} is not an enum (it is ${own.kind === "shell" ? "a shell type" : own.kind === "range" ? "a range type" : own.kind === "base" ? "a base type" : "a composite type"})`,
      },
    };
  }
  const message =
    !scope.managed.has(key) && scope.external.has(key)
      ? `${subject} targets an external type, which another tool owns; ${remedy}`
      : undeclared(identity, `${subject}: type ${label(identity)}`, scope);
  return { problem: { code: "UndeclaredType", identity, message } };
};

/**
 * `ALTER TYPE … ADD VALUE` folded into the declared type, with the label where PostgreSQL puts it:
 * at the end, or before or after the named one. `enum` is absent when the statement adds nothing.
 */
export const addEnumValue = (
  statement: AlterTypeAddValue,
  scope: EnumScope,
): { readonly enum?: DatabaseEnum; readonly problems: readonly EnumProblem[] } => {
  const identity = relationIdentity(statement.schema, statement.name);
  const subject = `ALTER TYPE ${label(identity)}`;
  const found = managedEnum(identity, subject, "add the label to its DECLARE EXTERNAL TYPE", scope);
  if ("problem" in found) {
    return { problems: [found.problem] };
  }
  const target = found.enum;
  const problem = (code: string, message: string) => ({ problems: [{ code, identity, message }] });
  const spelling = spellingProblems(
    identity,
    [statement.schema, statement.name],
    [statement.label],
  );
  if (target.values.includes(statement.label)) {
    if (statement.ifNotExists === true) {
      // PostgreSQL skips the label, whatever its position says.
      return { problems: [] };
    }
    return problem(
      "DuplicateEnumValue",
      `${subject} adds label ${JSON.stringify(statement.label)}, which the type already has`,
    );
  }
  let at = target.values.length;
  const { position } = statement;
  if (position !== undefined) {
    const neighbor = target.values.indexOf(position.label);
    if (neighbor < 0) {
      return problem(
        "UnknownEnumValue",
        `${subject} adds a label ${position.kind} ${JSON.stringify(position.label)}, which is not a label of the type`,
      );
    }
    at = position.kind === "BEFORE" ? neighbor : neighbor + 1;
  }
  return {
    enum: { ...target, values: target.values.toSpliced(at, 0, statement.label) },
    problems: spelling,
  };
};

/**
 * `DuplicateType` for each enum named like a relation with a row type, or like a type that an
 * extension of its schema provides.
 */
export const enumCollisions = (
  enums: readonly DatabaseEnum[],
  relation: (key: string) => string | undefined,
  extensions: readonly DatabaseExtension[],
): readonly EnumProblem[] =>
  enums.flatMap(({ identity }) => {
    const other = relation(tableKey(identity));
    const provided = extensionType(identity.name);
    const extension =
      provided === undefined
        ? undefined
        : extensions.find(
            (item) =>
              item.name === provided.extension.name &&
              (item.schema ?? defaultNamespace) === identity.schema,
          );
    return [
      ...(other === undefined
        ? []
        : [`has the name of ${other}, whose row type PostgreSQL gives that name`]),
      ...(extension === undefined
        ? []
        : [`has the name of a type that extension ${extension.name} provides in its schema`]),
    ].map((reason) => ({
      code: "DuplicateType",
      identity,
      message: `Type ${label(identity)} ${reason}`,
    }));
  });

/** `ShadowedTypeName` for an unqualified `CREATE TYPE` named like a `pg_catalog` type. */
export const shadowedTypeName = (
  statement: Pick<CreateEnumType, "name" | "schema">,
): EnumProblem | undefined =>
  statement.schema === undefined && isCatalogTypeName(statement.name)
    ? {
        code: "ShadowedTypeName",
        identity: relationIdentity(statement.schema, statement.name),
        message: `Type ${statement.name} has the name of a pg_catalog type, which an unqualified ${statement.name} still means; rename the type, or qualify its name here and wherever it is used`,
      }
    : undefined;

/** `value` with every user type name left in an expression replaced by its model value. */
export const modelUserTypes = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map(modelUserTypes) as T;
  }
  if (!isRecord(value)) {
    return value;
  }
  if (isUserTypeName(value)) {
    return Result.getOrThrow(toDataType(value)) as T;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, modelUserTypes(item)]),
  ) as T;
};

/**
 * The inverse of `modelUserTypes` on written statements: each enum value in a `type` field becomes
 * a type name. A malformed value is left, for the reparse of the output to refuse.
 */
export const enumTypeSyntax = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map(enumTypeSyntax) as T;
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (
        key === "type" &&
        isRecord(item) &&
        (item["kind"] === "enum" || item["kind"] === "composite" || item["kind"] === "domain")
      ) {
        const type = fromDataType(item);
        return [key, Result.isSuccess(type) ? type.success : item];
      }
      return [key, enumTypeSyntax(item)];
    }),
  ) as T;
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const declaration = (
  item: DatabaseEnum,
): Effect.Effect<{ labels: string[]; name: string; schema: string }, EncodeError> => {
  const identity: unknown = isRecord(item) ? item.identity : undefined;
  if (
    !isRecord(identity) ||
    identity["catalog"] !== undefined ||
    typeof identity["schema"] !== "string" ||
    typeof item.name !== "string" ||
    identity["name"] !== item.name
  ) {
    return refuse(
      "Database model contains an enum identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the enum name",
    );
  }
  if (!Array.isArray(item.values) || !item.values.every((value) => typeof value === "string")) {
    return refuse(`Enum ${identity["schema"]}.${item.name} has malformed values`);
  }
  return Effect.succeed({ labels: [...item.values], name: item.name, schema: identity["schema"] });
};

/** Enums in canonical order, by key. */
export const orderEnums = (enums: readonly DatabaseEnum[]): readonly DatabaseEnum[] =>
  enums.toSorted((left, right) =>
    compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
  );

/** The `CREATE TYPE` statements of a model, including a JSON-restored one, ordered by key. */
export const createEnumStatements = (
  model: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<readonly CreateEnumType[], EncodeError> =>
  Effect.gen(function* () {
    const enums: unknown = model.enums ?? [];
    if (!Array.isArray(enums) || !enums.every(isRecord)) {
      return yield* refuse("Database model contains malformed enums");
    }
    const items = yield* Effect.forEach(model.enums ?? [], declaration);
    for (const item of items) {
      if (!declared.has(item.schema)) {
        return yield* refuse(
          `Enum ${item.schema}.${item.name} is in an undeclared namespace ${item.schema}`,
        );
      }
    }
    return (yield* Effect.forEach(orderEnums(model.enums ?? []), declaration)).map((item) => ({
      _tag: "CreateEnumType" as const,
      ...item,
    }));
  });

/** The `DECLARE EXTERNAL TYPE` statements of external enums, ordered by key. */
export const externalEnumStatements = (
  enums: readonly DatabaseEnum[],
): Effect.Effect<readonly DeclareExternalType[], EncodeError> =>
  Effect.gen(function* () {
    yield* Effect.forEach(enums, declaration);
    return (yield* Effect.forEach(orderEnums(enums), declaration)).map((item) => ({
      _tag: "DeclareExternalType" as const,
      ...item,
    }));
  });
