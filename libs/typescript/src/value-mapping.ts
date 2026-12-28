import { Effect, Equal } from "effect";

import { CodegenError, tableKey } from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticElement,
  SemanticFact,
  SemanticHiddenColumn,
  SemanticRelation,
  SemanticValueDomain,
  SemanticWritePolicy,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { ResolvedTypeScriptProfile } from "./profile.ts";
import { typeScriptApplicationContract } from "./schema.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptHiddenColumn,
  TypeScriptLimits,
  TypeScriptNonNullValueType,
  TypeScriptRelation,
  TypeScriptValueType,
} from "./schema.ts";
import { exactInteger, nonFiniteOrder } from "./value-schemas.ts";
import { withoutLimits, withoutNonFinite } from "./value-walk.ts";

type Operation = Parameters<ResolvedTypeScriptProfile["resolveValueType"]>[1];
type ResolveValue = (kind?: SemanticValueDomain["kind"]) => TypeScriptNonNullValueType | undefined;
type Report = (code: string, message: string) => void;
type NonNullAtom = Exclude<TypeScriptNonNullValueType, { kind: "union" }>;

const sourceOrder = { byKind: 1, override: 0, runtime: 3, setting: 2 } as const;
const nullValue = { kind: "null" } as const;
const qualifiedName = ({ catalog, schema }: TableIdentity, ...names: string[]): string =>
  [catalog, schema, ...names]
    .filter((part) => part !== undefined)
    .map((part) => JSON.stringify(part))
    .join(".");

const readFact = <T>(fact: SemanticFact<T>, description: string, report: Report): T | undefined => {
  if (fact.status === "known") {
    return fact.value;
  }
  const reason = fact.status === "conditional" ? ` ${fact.reason}` : "";
  report(
    "typescript-unresolved-fact",
    `${description} is ${fact.status}.${reason} Resolve this fact before mapping.`,
  );
  return undefined;
};

const defaultValue = (kind: SemanticValueDomain["kind"]): NonNullAtom | undefined => {
  switch (kind) {
    case "real":
      return { kind: "primitive", name: "number" };
    case "text":
      return { kind: "primitive", name: "string" };
    default:
      return undefined;
  }
};

const mappingDomains = (
  { declared, possibleValues }: SemanticColumn["type"],
  mode: ResolvedTypeScriptProfile["mode"],
  operation: Operation,
  report: Report,
): readonly SemanticValueDomain[] | undefined => {
  if (mode === "conventional") {
    const domain = readFact(declared, `${operation} declared type expectation`, report);
    if (domain !== null) {
      return domain === undefined ? undefined : [domain];
    }
  }
  return readFact(possibleValues, `${operation} possible non-null domain list`, report);
};

const nonNullMembers = (value: TypeScriptNonNullValueType): readonly NonNullAtom[] =>
  value.kind === "union" ? value.members : [value];

/** Two values equal apart from `nonFinite`, with the union of it on each number. */
const mergeNonFinite = <Value extends TypeScriptValueType>(a: Value, b: Value): Value => {
  const merge = (a: TypeScriptValueType, b: TypeScriptValueType): unknown => {
    switch (a.kind) {
      case "primitive": {
        if (a.name !== "number") {
          return a;
        }
        const { nonFinite = [] } = b as typeof a;
        const union = nonFiniteOrder.filter(
          (value) => a.nonFinite?.includes(value) || nonFinite.includes(value),
        );
        return union.length === 0 ? a : { ...a, nonFinite: union };
      }
      case "array":
        return { ...a, element: merge(a.element, (b as typeof a).element) };
      case "object":
        return {
          ...a,
          properties: a.properties.map(({ name, value }, index) => ({
            name,
            value: merge(value, (b as typeof a).properties[index]!.value),
          })),
        };
      case "union":
        return {
          ...a,
          members: a.members.map((member, index) => merge(member, (b as typeof a).members[index]!)),
        };
      default:
        return a;
    }
  };
  return merge(a, b) as Value;
};

/** Merges two members of one type, keeping their limits only when both have the same. */
const mergeMembers = (a: NonNullAtom, b: NonNullAtom): NonNullAtom => {
  const value = mergeNonFinite(withoutLimits(a), withoutLimits(b));
  return a.kind === "limited" && b.kind === "limited" && Equal.equals(a.limits, b.limits)
    ? { kind: "limited", limits: a.limits, value }
    : value;
};

/** Adds members, merging those that differ only by `nonFinite` and limits. */
const pushDistinct = (members: NonNullAtom[], additions: readonly NonNullAtom[]): void => {
  const typeOf = (member: NonNullAtom) => withoutNonFinite(withoutLimits(member));
  for (const member of additions) {
    const type = typeOf(member);
    const index = members.findIndex((existing) => Equal.equals(typeOf(existing), type));
    if (index === -1) {
      members.push(member);
    } else {
      members[index] = mergeMembers(members[index]!, member);
    }
  }
};

/** The bound when it is an exact integer string that `representation` holds exactly. */
const exactBound = (
  bound: string | undefined,
  representation: "bigint" | "number" | "string",
): string | undefined =>
  bound !== undefined &&
  exactInteger.test(bound) &&
  (representation !== "number" || Number.isSafeInteger(Number(bound)))
    ? bound
    : undefined;

/**
 * The limits of a domain on a primitive representation (ADR 0052 Decision 3): only those that never
 * refuse a value the database stores unchanged.
 */
const domainLimits = (
  domain: SemanticValueDomain,
  representation: "bigint" | "boolean" | "number" | "string",
): TypeScriptLimits | undefined => {
  if (representation === "boolean") {
    return undefined;
  }
  if (domain.kind === "integer") {
    const minimum = exactBound(domain.minimum, representation);
    const maximum = exactBound(domain.maximum, representation);
    if (representation === "string") {
      if (minimum === undefined || maximum === undefined) {
        return undefined;
      }
      const digits = Math.max(...[minimum, maximum].map((bound) => bound.replace("-", "").length));
      return { decimal: { digits, scale: 0 } };
    }
    const limits: TypeScriptLimits = {
      ...(representation === "number" ? { integer: true } : {}),
      ...(minimum === undefined ? {} : { minimum }),
      ...(maximum === undefined ? {} : { maximum }),
    };
    return Object.keys(limits).length === 0 ? undefined : limits;
  }
  if (domain.kind === "decimal") {
    const { digits, radix, scale } = domain.precision ?? {};
    // The contract has no negative scale.
    return representation !== "bigint" && radix === 10 && scale !== undefined && scale >= 0
      ? { decimal: { digits: digits!, scale } }
      : undefined;
  }
  // A class marks a subset whose input forms differ from its stored form; values are literals.
  return domain.kind === "text" &&
    representation === "string" &&
    domain.class === undefined &&
    domain.values === undefined &&
    domain.maxLength !== undefined
    ? { maxLength: domain.maxLength }
    : undefined;
};

/** Builds a value type from at least one member. */
const valueOf = <Member extends TypeScriptValueType>(
  members: readonly Member[],
):
  | Member
  | { readonly kind: "union"; readonly members: readonly [Member, Member, ...Member[]] } => {
  const [first, second, ...rest] = members;
  return second === undefined ? first! : { kind: "union", members: [first!, second, ...rest] };
};

const identifier = /^[A-Za-z_$][\w$]*$/;
const fieldPath = (path: string, name: string): string =>
  `${path}.${identifier.test(name) ? name : JSON.stringify(name)}`;

interface DomainMapping {
  readonly allowedValues: ResolvedTypeScriptProfile["allowedValues"];
  /** Paths of nested values that have no non-null member and cannot be NULL. */
  readonly empty: string[];
  readonly kindValue: (kind: SemanticValueDomain["kind"]) => TypeScriptNonNullValueType | undefined;
  /** Whether top-level values carry limits: writes only, unless the profile drops them. */
  readonly limits: boolean;
  /** `kind at path`, or the bare kind at the top level. */
  readonly unsupported: string[];
}

/** Maps a non-null domain; records why in `mapping` when it returns `undefined`. */
const mapDomain = (
  domain: SemanticValueDomain,
  path: string,
  mapping: DomainMapping,
): readonly NonNullAtom[] | undefined => {
  // Allowed values are more precise than any kind policy, so they come first.
  if (
    domain.kind === "text" &&
    domain.values !== undefined &&
    mapping.allowedValues === "literals"
  ) {
    return domain.values.map((value) => ({ kind: "literal", value }));
  }
  // Only numeric domains have `nonFinite`, and only a `number` representation keeps it.
  const nonFinite = "nonFinite" in domain ? domain.nonFinite : undefined;
  const refine = (atom: NonNullAtom): NonNullAtom => {
    if (atom.kind !== "primitive") {
      return atom;
    }
    const value = nonFinite !== undefined && atom.name === "number" ? { ...atom, nonFinite } : atom;
    const limits = mapping.limits && path === "" ? domainLimits(domain, atom.name) : undefined;
    return limits === undefined ? value : { kind: "limited", limits, value };
  };
  const configured = mapping.kindValue(domain.kind);
  if (configured !== undefined) {
    return nonNullMembers(configured).map(refine);
  }
  const nonEmpty = (
    members: readonly (NonNullAtom | typeof nullValue)[] | undefined,
    memberPath: string,
  ): TypeScriptValueType | undefined => {
    if (members?.length === 0) {
      mapping.empty.push(memberPath);
      return undefined;
    }
    return members === undefined ? undefined : valueOf(members);
  };
  const mapElement = (
    { domain: nested, nullable }: SemanticElement,
    elementPath: string,
  ): TypeScriptValueType | undefined => {
    const members = mapDomain(nested, elementPath, mapping);
    return nonEmpty(
      members === undefined || !nullable ? members : [...members, nullValue],
      elementPath,
    );
  };
  switch (domain.kind) {
    case "list": {
      const element = mapElement(domain.element, `${path}[]`);
      return element === undefined ? undefined : [{ element, kind: "array" }];
    }
    case "struct": {
      const values = domain.fields.map((field) => mapElement(field, fieldPath(path, field.name)));
      return values.some((value) => value === undefined)
        ? undefined
        : [
            {
              kind: "object",
              properties: domain.fields.map(({ name }, index) => ({ name, value: values[index]! })),
            },
          ];
    }
    case "map": {
      const key = nonEmpty(mapDomain(domain.key, `${path}{key}`, mapping), `${path}{key}`);
      const value = mapElement(domain.value, `${path}{value}`);
      if (key === undefined || value === undefined) {
        return undefined;
      }
      const properties = [
        { name: "key", value: key },
        { name: "value", value },
      ];
      return [{ element: { kind: "object", properties }, kind: "array" }];
    }
    default: {
      const value = defaultValue(domain.kind);
      if (value === undefined) {
        mapping.unsupported.push(path === "" ? domain.kind : `${domain.kind} at ${path}`);
        return undefined;
      }
      return [refine(value)];
    }
  }
};

const mapNonNullMembers = (
  column: SemanticColumn,
  operation: Operation,
  profile: ResolvedTypeScriptProfile,
  resolve: ResolveValue,
  report: Report,
): readonly NonNullAtom[] | undefined => {
  const override = resolve();
  if (override !== undefined) {
    return nonNullMembers(override);
  }
  const domains = mappingDomains(column.type, profile.mode, operation, report);
  if (domains === undefined) {
    return undefined;
  }

  const members: NonNullAtom[] = [];
  const mapping: DomainMapping = {
    allowedValues: profile.allowedValues,
    empty: [],
    // The column override is ruled out, so this reaches the per-operation kind policy.
    kindValue: resolve,
    limits: profile.limits && operation !== "select",
    unsupported: [],
  };
  const kinds = [...new Set(domains.map(({ kind }) => kind))].sort(compareCodePoints);
  for (const kind of kinds) {
    for (const domain of domains.filter((candidate) => candidate.kind === kind)) {
      const mapped = mapDomain(domain, "", mapping);
      if (mapped !== undefined) {
        pushDistinct(members, mapped);
      }
    }
  }
  const unsupported = [...new Set(mapping.unsupported)];
  if (unsupported.length > 0) {
    report(
      "typescript-unsupported-domain",
      `No TypeScript representation for the ${operation} domains ${unsupported.join(", ")}. Configure a semantic-kind or qualified column type override for this operation.`,
    );
  }
  const empty = [...new Set(mapping.empty)];
  if (empty.length > 0) {
    report(
      "typescript-empty-domain",
      `The ${operation} operation has no representable values at ${empty.join(", ")}. Check the resolved value and NULL facts.`,
    );
  }
  return unsupported.length > 0 || empty.length > 0 ? undefined : members;
};

const mapValue = (
  column: SemanticColumn,
  operation: Operation,
  nullable: boolean,
  profile: ResolvedTypeScriptProfile,
  resolve: ResolveValue,
  report: Report,
): TypeScriptValueType | undefined => {
  const nonNull = mapNonNullMembers(column, operation, profile, resolve, report);
  if (nonNull === undefined) {
    return undefined;
  }
  const [first, second, ...rest] = nullable ? [...nonNull, nullValue] : nonNull;
  if (first === undefined) {
    report(
      "typescript-empty-domain",
      `The ${operation} operation has no representable values. Check the resolved value and NULL facts.`,
    );
    return undefined;
  }
  return second === undefined ? first : { kind: "union", members: [first, second, ...rest] };
};

/** The comment property of a mapped table or column, absent when there is nothing to carry. */
const documentation = (comment: string | undefined, profile: ResolvedTypeScriptProfile) =>
  comment === undefined || !profile.comments ? {} : { comment };

const mapColumn = (
  column: SemanticColumn,
  tableName: string,
  profile: ResolvedTypeScriptProfile,
  diagnostics: CodegenDiagnostic[],
): TypeScriptColumn | undefined => {
  const { identity } = column;
  const name = qualifiedName(identity.table, tableName, column.name);
  const report: Report = (code, message) => {
    diagnostics.push({
      code,
      message: `Column ${name}: ${message}`,
      severity: "error",
      subjects: [{ identity, kind: "column" }],
    });
  };

  const operationNotes = new Map<Operation, string>();
  const mapOperation = (operation: Operation, nullable: boolean) => {
    const sources = new Map<string, number>();
    const value = mapValue(
      column,
      operation,
      nullable,
      profile,
      (kind) => {
        const resolved = profile.resolveValueType(identity, operation, kind);
        const source = resolved?.source;
        if (source !== undefined) {
          const note = source.level === "override" ? `override ${name}` : source.note;
          sources.set(note, sourceOrder[source.level]);
        }
        return resolved?.value;
      },
      report,
    );
    operationNotes.set(
      operation,
      [...sources]
        .sort(([a, levelA], [b, levelB]) => levelA - levelB || compareCodePoints(a, b))
        .map(([note]) => note)
        .join(", "),
    );
    return value;
  };

  const mapWrite = <Omission extends "allowed" | "required">(
    operation: "insert" | "update",
    policy: SemanticWritePolicy,
    omission: () => Omission | undefined,
  ) => {
    const allowed = readFact(policy.allowed, `${operation} permission`, report);
    if (allowed !== true) {
      return allowed === false ? { allowed: false as const } : undefined;
    }

    const nullPolicy = readFact(policy.explicitNull, `${operation} explicit NULL behavior`, report);
    const omit = omission();
    // Omission requests automatic allocation for omittable identities.
    const value =
      nullPolicy === undefined ? undefined : mapOperation(operation, nullPolicy === "accepted");
    return omit === undefined || value === undefined
      ? undefined
      : { allowed: true as const, omission: omit, value };
  };

  const nullable = readFact(column.readNullable, "select nullability", report);
  const select = nullable === undefined ? undefined : mapOperation("select", nullable);
  const insert = mapWrite("insert", column.insert, () =>
    readFact(column.insert.omission, "insert omission", report),
  );
  const update = mapWrite("update", column.update, () => "allowed" as const);
  if (select === undefined || insert === undefined || update === undefined) {
    return undefined;
  }
  const selectNote = operationNotes.get("select")!;
  const notes = [...operationNotes.values()].every((note) => note === selectNote)
    ? selectNote
      ? [selectNote]
      : []
    : [...operationNotes].flatMap(([operation, note]) => (note ? [`${operation}: ${note}`] : []));
  return {
    ...documentation(column.comment, profile),
    database: { declared: column.type.declared },
    identity,
    insert,
    ...(notes.length === 0 ? {} : { notes }),
    propertyName: column.name,
    select,
    update,
  };
};

const unwritable: SemanticColumn["update"] = {
  allowed: { status: "known", value: false },
  explicitNull: { status: "known", value: "rejected" },
};

/**
 * A hidden column is mapped as a column that is only read. An opaque one without a representation has
 * no `select` value: no row holds it, so it must not fail the schema.
 */
const mapHiddenColumn = (
  column: SemanticHiddenColumn,
  tableName: string,
  profile: ResolvedTypeScriptProfile,
  diagnostics: CodegenDiagnostic[],
): TypeScriptHiddenColumn | undefined => {
  const { declared } = column.type;
  if (
    declared.status === "known" &&
    declared.value?.kind === "opaque" &&
    profile.resolveValueType(column.identity, "select", "opaque") === undefined
  ) {
    return { database: { declared }, identity: column.identity, propertyName: column.name };
  }
  const mapped = mapColumn(
    {
      ...column,
      computed: { status: "known", value: null },
      default: { status: "known", value: "none" },
      identityGeneration: { status: "known", value: "none" },
      insert: { ...unwritable, omission: { status: "known", value: "allowed" } },
      update: unwritable,
    },
    tableName,
    profile,
    diagnostics,
  );
  if (mapped === undefined) {
    return undefined;
  }
  const { insert: _insert, update: _update, ...read } = mapped;
  return read;
};

/** The SQL name of each column of each resolved table, by its key: facts name columns by key. */
type ColumnNames = ReadonlyMap<string, ReadonlyMap<string, string>>;

const columnNamesOf = (schema: SemanticDatabaseSchema): ColumnNames =>
  new Map(
    schema.relations.flatMap((relation) =>
      relation.status === "resolved"
        ? [
            [
              tableKey(relation.identity),
              new Map(
                [...relation.columns, ...(relation.hiddenColumns ?? [])].map((column) => [
                  column.identity.key,
                  column.name,
                ]),
              ),
            ] as const,
          ]
        : [],
    ),
  );

/** The kind of a relation as a message names it. */
export const relationNoun = ({ kind }: { readonly kind: SemanticRelation["kind"] }): string =>
  kind === "virtualTable" ? "virtual table" : kind;

const mapRelation = (
  relation: SemanticRelation,
  profile: ResolvedTypeScriptProfile,
  diagnostics: CodegenDiagnostic[],
  names: ColumnNames,
): TypeScriptRelation => {
  const { identity, kind, name, status } = relation;
  if (status === "resolved" && kind !== "view") {
    const columns = relation.columns.flatMap(
      (column) => mapColumn(column, name, profile, diagnostics) ?? [],
    );
    const hiddenColumns = (relation.hiddenColumns ?? []).flatMap(
      (column) => mapHiddenColumn(column, name, profile, diagnostics) ?? [],
    );
    // Facts passed through as the semantic model gives them, columns named as properties.
    const own = names.get(tableKey(identity));
    const named = (map: ReadonlyMap<string, string> | undefined, keys: readonly string[]) =>
      keys.map((key) => map?.get(key) ?? key);
    const keys = [...relation.keys]
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "primary" ? -1 : 1))
      .map((key) => ({ columns: named(own, key.columns), kind: key.kind }));
    const foreignKeys = relation.foreignKeys.flatMap((foreignKey) =>
      foreignKey.target.status === "resolved"
        ? [
            {
              columns: named(own, foreignKey.columns),
              ...(foreignKey.name === undefined ? {} : { name: foreignKey.name }),
              target: {
                columns: named(
                  names.get(tableKey(foreignKey.target.table)),
                  foreignKey.target.columns,
                ),
                table: foreignKey.target.table,
              },
            },
          ]
        : [],
    );
    return {
      columns,
      ...documentation(relation.comment, profile),
      foreignKeys,
      ...(hiddenColumns.length ? { hiddenColumns } : {}),
      identity,
      keys,
      kind,
      propertyName: name,
      status: "mapped",
    };
  }

  const relationStatus = status === "resolved" ? "unsupported" : status;
  diagnostics.push({
    code: `typescript-${relationStatus}-relation`,
    message: `The ${relationNoun(relation)} ${qualifiedName(identity, name)} is ${relationStatus} and has no mapped TypeScript properties.`,
    severity: "warning",
    subjects: [{ identity, kind: "relation" }],
  });
  const columnNames =
    status === "resolved" ? relation.columns.map((column) => column.name) : relation.columnNames;
  return {
    ...(columnNames === undefined ? {} : { columnNames }),
    identity,
    kind,
    name,
    status: relationStatus,
  };
};

/** Map operation values under a resolved profile before applying brand policy. */
export const mapTypeScriptValues = (
  schema: SemanticDatabaseSchema,
  profile: ResolvedTypeScriptProfile,
): Effect.Effect<TypeScriptApplicationSchema, CodegenError> =>
  Effect.suspend(() => {
    const diagnostics: CodegenDiagnostic[] = [];
    const names = columnNamesOf(schema);
    const relations = schema.relations.map((relation) =>
      mapRelation(relation, profile, diagnostics, names),
    );
    if (diagnostics.some(({ severity }) => severity === "error")) {
      return Effect.fail(
        new CodegenError({
          code: "typescript-value-mapping-failed",
          diagnostics,
          message: "Could not map TypeScript column values",
        }),
      );
    }
    return Effect.succeed({
      brand: profile.branding.property,
      contract: typeScriptApplicationContract,
      diagnostics,
      dialect: schema.dialect,
      namedTypes: [],
      relations,
    });
  });
