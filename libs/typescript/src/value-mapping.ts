import { Effect, Equal } from "effect";

import { CodegenError } from "@uncutsql/core";
import type {
  CodegenDiagnostic,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticFact,
  SemanticRelation,
  SemanticValueDomain,
  SemanticWritePolicy,
  TableIdentity,
} from "@uncutsql/core";

import type { ResolvedTypeScriptProfile } from "./profile.ts";
import { typeScriptApplicationContract } from "./schema.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptNonNullValueType,
  TypeScriptRelation,
  TypeScriptValueType,
} from "./schema.ts";

type Operation = Parameters<ResolvedTypeScriptProfile["valueType"]>[1];
type Report = (code: string, message: string) => void;
type NonNullAtom = Exclude<TypeScriptNonNullValueType, { kind: "union" }>;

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

const mapNonNullMembers = (
  column: SemanticColumn,
  operation: Operation,
  profile: ResolvedTypeScriptProfile,
  report: Report,
): readonly NonNullAtom[] | undefined => {
  const override = profile.valueType(column.identity, operation);
  if (override !== undefined) {
    return nonNullMembers(override);
  }
  const domains = mappingDomains(column.type, profile.mode, operation, report);
  if (domains === undefined) {
    return undefined;
  }

  const members: NonNullAtom[] = [];
  const unsupported: SemanticValueDomain["kind"][] = [];
  const kinds = [...new Set(domains.map(({ kind }) => kind))].sort();
  for (const kind of kinds) {
    const value = profile.valueType(column.identity, operation, kind) ?? defaultValue(kind);
    if (value === undefined) {
      unsupported.push(kind);
      continue;
    }
    for (const member of nonNullMembers(value)) {
      if (!members.some((existing) => Equal.equals(existing, member))) {
        members.push(member);
      }
    }
  }
  if (unsupported.length > 0) {
    report(
      "typescript-unsupported-domain",
      `No TypeScript representation for the ${operation} domains ${unsupported.join(", ")}. Configure a semantic-kind or qualified column type override for this operation.`,
    );
    return undefined;
  }
  return members;
};

const mapValue = (
  column: SemanticColumn,
  operation: Operation,
  nullable: boolean,
  profile: ResolvedTypeScriptProfile,
  report: Report,
): TypeScriptValueType | undefined => {
  const nonNull = mapNonNullMembers(column, operation, profile, report);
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

const mapColumn = (
  column: SemanticColumn,
  tableName: string,
  profile: ResolvedTypeScriptProfile,
  diagnostics: CodegenDiagnostic[],
): TypeScriptColumn | undefined => {
  const { identity } = column;
  const report: Report = (code, message) => {
    diagnostics.push({
      code,
      message: `Column ${qualifiedName(identity.table, tableName, column.name)}: ${message}`,
      severity: "error",
      subjects: [{ identity, kind: "column" }],
    });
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
      nullPolicy === undefined
        ? undefined
        : mapValue(column, operation, nullPolicy === "accepted", profile, report);
    return omit === undefined || value === undefined
      ? undefined
      : { allowed: true as const, omission: omit, value };
  };

  const nullable = readFact(column.readNullable, "select nullability", report);
  const select =
    nullable === undefined ? undefined : mapValue(column, "select", nullable, profile, report);
  const insert = mapWrite("insert", column.insert, () =>
    readFact(column.insert.omission, "insert omission", report),
  );
  const update = mapWrite("update", column.update, () => "allowed" as const);
  if (select === undefined || insert === undefined || update === undefined) {
    return undefined;
  }
  return { identity, insert, propertyName: column.name, select, update };
};

const mapRelation = (
  relation: SemanticRelation,
  profile: ResolvedTypeScriptProfile,
  diagnostics: CodegenDiagnostic[],
): TypeScriptRelation => {
  const { identity, kind, name, status } = relation;
  if (status === "resolved" && kind === "table") {
    const columns = relation.columns.flatMap(
      (column) => mapColumn(column, name, profile, diagnostics) ?? [],
    );
    return { columns, identity, kind, propertyName: name, status: "mapped" };
  }

  const relationStatus = status === "resolved" ? "unsupported" : status;
  diagnostics.push({
    code: `typescript-${relationStatus}-relation`,
    message: `The ${kind} ${qualifiedName(identity, name)} is ${relationStatus} and has no mapped TypeScript properties.`,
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
    const relations = schema.relations.map((relation) =>
      mapRelation(relation, profile, diagnostics),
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
      contract: typeScriptApplicationContract,
      diagnostics,
      namedTypes: [],
      relations,
    });
  });
