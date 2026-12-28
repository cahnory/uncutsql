// Domains (ADR 0057 Decision 7): the model of `CREATE DOMAIN` and of each `ALTER DOMAIN` action.
// The definition of a domain holds the properties that are not PostgreSQL's defaults:
// `postgresql:type` (the base type, any column type, another domain included),
// `postgresql:collation` and `postgresql:collationSchema`, `postgresql:default` (the expression),
// `postgresql:notNull` (`{ name }`), `postgresql:checks` (`{ expression, name, notValid? }` in the
// order of creation) and `postgresql:owner` (a role as written).
import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseDomain, DatabaseSchema, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type {
  AlterDomain,
  CreateDomain,
  DomainCheck,
  DomainNotNull,
  DomainQualifier,
} from "../codecs/create-domain.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { domainCollationKey, domainCollationSchemaKey } from "./collation-keys.ts";
import type { CollationProblem, CollationReference } from "./collations.ts";
import { fromDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { relationIdentity } from "./identity.ts";

const typeKey = "postgresql:type";
export const defaultKey = "postgresql:default";
const notNullKey = "postgresql:notNull";
const checksKey = "postgresql:checks";
const domainOwnerKey = "postgresql:owner";

/**
 * One `CHECK` constraint of a domain; `notValid` is `true` or absent. `comment` is its
 * `COMMENT ON CONSTRAINT … ON DOMAIN`, absent when none: core never reads it (ADR 0061 Decision 14.1).
 */
export interface DomainConstraint {
  readonly comment?: string;
  readonly expression: SchemaValue;
  readonly name: string;
  readonly notValid?: true;
}

/** A problem of a domain statement; `code` is the diagnostic code. */
export interface DomainProblem {
  readonly code: string;
  readonly message: string;
}

type Definition = DatabaseDomain["definition"];

/** The base type of a domain. */
export const baseOf = (domain: DatabaseDomain): DataType =>
  domain.definition[typeKey] as unknown as DataType;

/** The `CHECK` constraints of a domain, in order. */
export const domainChecks = (domain: DatabaseDomain): readonly DomainConstraint[] => {
  const checks: unknown = domain.definition[checksKey];
  return Array.isArray(checks) ? (checks as readonly DomainConstraint[]) : [];
};

/** The `NOT NULL` constraint of a domain, if it has one. */
export const notNullOf = (
  domain: DatabaseDomain,
): { readonly comment?: string; readonly name: string } | undefined => {
  const found: unknown = domain.definition[notNullKey];
  return isRecord(found)
    ? (found as { readonly comment?: string; readonly name: string })
    : undefined;
};

/** The names of the constraints of a domain a comment can name: its checks and its `NOT NULL`. */
export const domainConstraintNames = (domain: DatabaseDomain): readonly string[] => [
  ...domainChecks(domain).map((item) => item.name),
  ...(notNullOf(domain) === undefined ? [] : [notNullOf(domain)!.name]),
];

/** The domain with the comment of its constraint `name` set, or removed for `undefined`. */
export const withConstraintComment = (
  domain: DatabaseDomain,
  name: string,
  comment: string | undefined,
): DatabaseDomain => {
  const commented = <T extends { readonly comment?: string }>(entry: T): T => {
    const { comment: _, ...rest } = entry;
    return (comment === undefined ? rest : { ...rest, comment }) as unknown as T;
  };
  const notNull = notNullOf(domain);
  return changed(
    domain,
    notNull?.name === name
      ? { [notNullKey]: commented(notNull) as unknown as SchemaValue }
      : {
          [checksKey]: domainChecks(domain).map((item) =>
            item.name === name ? commented(item) : item,
          ) as unknown as SchemaValue,
        },
  );
};

/** The role recorded as the owner of a domain, if any. */
export const domainOwner = (domain: DatabaseDomain): string | undefined => {
  const owner: unknown = domain.definition[domainOwnerKey];
  return typeof owner === "string" ? owner : undefined;
};

/** The domain with `changes` applied to its definition; a `undefined` value removes the key. */
const changed = (
  domain: DatabaseDomain,
  changes: Readonly<Record<string, SchemaValue | undefined>>,
): DatabaseDomain => {
  const definition: Record<string, SchemaValue> = { ...domain.definition };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) {
      delete definition[key];
    } else {
      definition[key] = value;
    }
  }
  return { ...domain, definition: definition as Definition };
};

/** The scope of the replay that a domain statement reads. */
export interface DomainScope {
  /** Resolves the function calls of a `CHECK` or `DEFAULT` expression, reporting what fails. */
  readonly calls: <T>(position: "check" | "default", place: string, node: T) => T;
  readonly collationProblem: (reference: CollationReference) => CollationProblem | undefined;
  /** The constraint names that other objects of the schema hold, which a derived name avoids. */
  /** The name PostgreSQL gives `<name1>_<label>`, within 63 bytes. */
  readonly makeName: (name1: string, label: string) => string;
  readonly reserved: (schema: string) => ReadonlySet<string>;
  /** Problems of the expressions, as the replay reports them; none when the expression holds. */
  readonly scan: (place: string, expression: unknown) => void;
}

const problem = (code: string, message: string): { readonly problem: DomainProblem } => ({
  problem: { code, message },
});

/** The column references of an expression: `[table.]column`, as written. */
const columnReferences = (node: unknown): readonly { column: string; table?: string }[] => {
  if (Array.isArray(node)) {
    return node.flatMap(columnReferences);
  }
  if (!isRecord(node)) {
    return [];
  }
  return node["_tag"] === "ColumnReference"
    ? [node as { column: string; table?: string }]
    : Object.values(node).flatMap(columnReferences);
};

/** What PostgreSQL refuses in the expression of a `DEFAULT`: a column reference. */
const defaultProblem = (expression: unknown) =>
  columnReferences(expression).length > 0
    ? problem("IncompatibleChange", "cannot use column reference in DEFAULT expression")
    : undefined;

/** What PostgreSQL refuses in a `CHECK`: any column reference but `VALUE`. */
const checkProblem = (expression: unknown) => {
  for (const found of columnReferences(expression)) {
    if (found.table !== undefined) {
      return problem(
        "IncompatibleChange",
        `missing FROM-clause entry for table ${JSON.stringify(found.table)}`,
      );
    }
    if (found.column !== "value") {
      return problem("IncompatibleChange", `column ${JSON.stringify(found.column)} does not exist`);
    }
  }
  return undefined;
};

/** The name a constraint gets: its own, or the derived one, which no other constraint holds. */
const chooseName = (
  makeName: DomainScope["makeName"],
  domain: string,
  label: string,
  taken: ReadonlySet<string>,
  written: string | undefined,
): string => {
  if (written !== undefined) {
    return written;
  }
  let name = makeName(domain, label);
  for (let count = 1; taken.has(name); count++) {
    name = makeName(domain, `${label}${count}`);
  }
  return name;
};

const names = domainConstraintNames;

/** Whether the domain has a constraint of that name, a `NOT NULL` one included. */
const holds = (domain: DatabaseDomain, name: string): boolean =>
  notNullOf(domain)?.name === name || domainChecks(domain).some((item) => item.name === name);

const taken = (domain: DatabaseDomain, scope: DomainScope): ReadonlySet<string> =>
  new Set([...names(domain), ...scope.reserved(domain.identity.schema!)]);

const duplicate = (domain: DatabaseDomain, name: string) =>
  problem(
    "DuplicateConstraintName",
    `constraint ${JSON.stringify(name)} for domain ${JSON.stringify(domain.name)} already exists`,
  );

/** Adds a `CHECK` or `NOT NULL`; a `NOT NULL` on a domain that has one adds nothing. */
const withConstraint = (
  domain: DatabaseDomain,
  constraint: DomainCheck | DomainNotNull,
  notValid: boolean,
  scope: DomainScope,
): { readonly domain: DatabaseDomain } | { readonly problem: DomainProblem } => {
  if (constraint.name !== undefined && names(domain).includes(constraint.name)) {
    // A `NOT NULL` of a domain that has one is skipped, but not before its name is checked.
    return duplicate(domain, constraint.name);
  }
  if (constraint._tag === "DomainNotNull") {
    return notNullOf(domain) === undefined
      ? {
          domain: changed(domain, {
            [notNullKey]: {
              name: chooseName(
                scope.makeName,
                domain.name,
                "not_null",
                taken(domain, scope),
                constraint.name,
              ),
            },
          }),
        }
      : { domain };
  }
  const found = checkProblem(constraint.expression);
  if (found !== undefined) {
    return found;
  }
  scope.scan(`a check constraint of domain ${domain.name}`, constraint.expression);
  const name = chooseName(
    scope.makeName,
    domain.name,
    "check",
    taken(domain, scope),
    constraint.name,
  );
  const resolved = scope.calls(
    "check",
    `check constraint ${name} of domain ${domain.identity.schema}.${domain.name}`,
    constraint.expression,
  );
  const entry: DomainConstraint = {
    expression: resolved as unknown as SchemaValue,
    name,
    ...(notValid ? { notValid: true as const } : {}),
  };
  return {
    domain: changed(domain, {
      [checksKey]: [...domainChecks(domain), entry] as unknown as SchemaValue,
    }),
  };
};

/** The model of `CREATE DOMAIN`, with the base type the replay resolved. */
export const domainModel = (
  statement: CreateDomain,
  base: Result.Result<DataType, { readonly message: string; readonly pseudo?: string }>,
  scope: DomainScope,
): { readonly domain: DatabaseDomain } | { readonly problem: DomainProblem } => {
  const identity = relationIdentity(statement.schema, statement.name);
  if (Result.isFailure(base)) {
    return problem(
      "InvalidDataType",
      base.failure.pseudo === undefined
        ? base.failure.message
        : `${JSON.stringify(base.failure.pseudo.replaceAll('"', ""))} is not a valid base type for a domain`,
    );
  }
  let domain: DatabaseDomain = {
    definition: { [typeKey]: base.success as unknown as SchemaValue },
    identity,
    name: identity.name,
  };
  let collate: CollationReference | undefined;
  let defaulted = false;
  let nullity: "NOT NULL" | "NULL" | undefined;
  for (const qualifier of statement.qualifiers) {
    switch (qualifier._tag) {
      case "DomainCollate": {
        if (collate !== undefined) {
          return problem("IncompatibleChange", "multiple COLLATE clauses not allowed");
        }
        collate = qualifier;
        const found = scope.collationProblem({
          collation: qualifier.collation,
          collationSchema: qualifier.collationSchema,
        });
        if (found !== undefined) {
          return { problem: found };
        }
        domain = changed(domain, {
          [domainCollationKey]: qualifier.collation,
          [domainCollationSchemaKey]: qualifier.collationSchema,
        });
        break;
      }
      case "DomainDefault": {
        if (defaulted) {
          return problem("IncompatibleChange", "multiple default expressions");
        }
        defaulted = true;
        const found = defaultProblem(qualifier.expression);
        if (found !== undefined) {
          return found;
        }
        scope.scan(`the default of domain ${identity.name}`, qualifier.expression);
        const resolved = scope.calls(
          "default",
          `the default of domain ${identity.schema}.${identity.name}`,
          qualifier.expression,
        );
        domain = changed(domain, { [defaultKey]: resolved as unknown as SchemaValue });
        break;
      }
      case "DomainNull":
        if (nullity === "NOT NULL") {
          return problem("IncompatibleChange", "conflicting NULL/NOT NULL constraints");
        }
        nullity = "NULL";
        break;
      case "DomainNotNull": {
        if (nullity === "NULL") {
          return problem("IncompatibleChange", "conflicting NULL/NOT NULL constraints");
        }
        if (nullity === "NOT NULL") {
          return problem("IncompatibleChange", "redundant NOT NULL constraint definition");
        }
        nullity = "NOT NULL";
        const added = withConstraint(domain, qualifier, false, scope);
        if ("problem" in added) {
          return added;
        }
        domain = added.domain;
        break;
      }
      case "DomainCheck": {
        const added = withConstraint(domain, qualifier, false, scope);
        if ("problem" in added) {
          return added;
        }
        domain = added.domain;
        break;
      }
    }
  }
  return { domain };
};

/** The domain after an `ALTER DOMAIN` action that changes its definition (not its identity). */
export const alteredDomain = (
  domain: DatabaseDomain,
  statement: AlterDomain,
  scope: DomainScope,
): { readonly domain: DatabaseDomain } | { readonly problem: DomainProblem } => {
  const missing = (name: string, form: "of" | "for") =>
    problem(
      "UndeclaredConstraint",
      form === "of"
        ? `constraint ${JSON.stringify(name)} of domain ${JSON.stringify(domain.name)} does not exist`
        : `constraint ${JSON.stringify(name)} for domain ${domain.name} does not exist`,
    );
  switch (statement._tag) {
    case "AlterDomainSetDefault": {
      const found = defaultProblem(statement.expression);
      if (found !== undefined) {
        return found;
      }
      scope.scan(`the default of domain ${domain.name}`, statement.expression);
      const resolved = scope.calls(
        "default",
        `the default of domain ${domain.identity.schema}.${domain.name}`,
        statement.expression,
      );
      return { domain: changed(domain, { [defaultKey]: resolved as unknown as SchemaValue }) };
    }
    case "AlterDomainDropDefault":
      return { domain: changed(domain, { [defaultKey]: undefined }) };
    case "AlterDomainSetNotNull":
      return withConstraint(domain, { _tag: "DomainNotNull" }, false, scope);
    case "AlterDomainDropNotNull":
      return { domain: changed(domain, { [notNullKey]: undefined }) };
    case "AlterDomainAddConstraint":
      return withConstraint(domain, statement.constraint, statement.notValid === true, scope);
    case "AlterDomainDropConstraint": {
      const own = notNullOf(domain)?.name === statement.constraint;
      const checks = domainChecks(domain);
      if (!holds(domain, statement.constraint)) {
        return statement.ifExists === true ? { domain } : missing(statement.constraint, "of");
      }
      const left = checks.filter((item) => item.name !== statement.constraint);
      return {
        domain: changed(domain, {
          [checksKey]: left.length === 0 ? undefined : (left as unknown as SchemaValue),
          ...(own ? { [notNullKey]: undefined } : {}),
        }),
      };
    }
    case "AlterDomainRenameConstraint": {
      const own = notNullOf(domain)?.name === statement.constraint;
      const checks = domainChecks(domain);
      if (!holds(domain, statement.constraint)) {
        return missing(statement.constraint, "for");
      }
      if (statement.target !== statement.constraint && names(domain).includes(statement.target)) {
        return problem(
          "DuplicateConstraintName",
          `constraint ${JSON.stringify(statement.target)} for domain ${domain.name} already exists`,
        );
      }
      return {
        domain: changed(
          domain,
          own
            ? { [notNullKey]: { ...notNullOf(domain), name: statement.target } }
            : {
                [checksKey]: checks.map((item) =>
                  item.name === statement.constraint ? { ...item, name: statement.target } : item,
                ) as unknown as SchemaValue,
              },
        ),
      };
    }
    case "AlterDomainValidateConstraint": {
      if (notNullOf(domain)?.name === statement.constraint) {
        return problem(
          "WrongObjectKind",
          `constraint ${JSON.stringify(statement.constraint)} of domain ${JSON.stringify(domain.name)} is not a check constraint`,
        );
      }
      const checks = domainChecks(domain);
      if (!checks.some((item) => item.name === statement.constraint)) {
        return missing(statement.constraint, "of");
      }
      return {
        domain: changed(domain, {
          [checksKey]: checks.map((item) => {
            if (item.name !== statement.constraint) {
              return item;
            }
            const { notValid: _notValid, ...valid } = item;
            return valid;
          }) as unknown as SchemaValue,
        }),
      };
    }
    case "AlterDomainOwner":
      // `OWNER TO` an owner word is the default, which is no property (ADR 0074 Decision 7.1).
      return {
        domain: changed(domain, {
          [domainOwnerKey]: isOwnerWord(statement.role) ? undefined : statement.role,
        }),
      };
    case "AlterDomainRename":
    case "AlterDomainSetSchema":
      return { domain };
  }
};

/** `DuplicateType` for each domain named like a relation, a sequence or an index. */
export const domainCollisions = (
  domains: readonly DatabaseDomain[],
  holder: (key: string) => string | undefined,
): readonly {
  readonly code: string;
  readonly identity: TableIdentity;
  readonly message: string;
}[] =>
  domains.flatMap(({ identity }) => {
    const other = holder(tableKey(identity));
    return other === undefined
      ? []
      : [
          {
            code: "DuplicateType",
            identity,
            message: `Domain ${identity.schema}.${identity.name} has the name of ${other}: relation ${JSON.stringify(identity.name)} already exists`,
          },
        ];
  });

/**
 * `type` with every domain replaced by its base type, recursively: what typing, casts and
 * operators see. Dimensions add up. A domain the model does not hold stays as it is.
 */
export const throughDomains = (
  type: DataType,
  domains: readonly DatabaseDomain[] | undefined,
): DataType => {
  let current = type;
  const seen = new Set<string>();
  while (current.kind === "domain") {
    const key = tableKey({ name: current.name, schema: current.schema });
    const found = domains?.find((item) => tableKey(item.identity) === key);
    if (found === undefined || seen.has(key)) {
      return current;
    }
    seen.add(key);
    const base = baseOf(found);
    const dimensions = (current.dimensions ?? 0) + (base.dimensions ?? 0);
    const { dimensions: _dimensions, ...rest } = base;
    current = (dimensions === 0 ? rest : { ...rest, dimensions }) as DataType;
  }
  return current;
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The domains of a model, ordered by key. */
export const orderDomains = (domains: readonly DatabaseDomain[]): readonly DatabaseDomain[] =>
  domains.toSorted((left, right) =>
    compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
  );

/** The domains in the order they are created: a domain follows the domain it is built on. */
const creationOrder = (domains: readonly DatabaseDomain[]): readonly DatabaseDomain[] => {
  const ordered = orderDomains(domains);
  const placed = new Set<string>();
  const result: DatabaseDomain[] = [];
  const place = (domain: DatabaseDomain, path: ReadonlySet<string>): void => {
    const key = tableKey(domain.identity);
    if (placed.has(key) || path.has(key)) {
      return;
    }
    const base = baseOf(domain);
    const under =
      base.kind === "domain"
        ? ordered.find((item) => tableKey(item.identity) === tableKey(base as TableIdentity))
        : undefined;
    if (under !== undefined) {
      place(under, new Set([...path, key]));
    }
    placed.add(key);
    result.push(domain);
  };
  ordered.forEach((domain) => place(domain, new Set()));
  return result;
};

/**
 * The statements that create the domains of a model: `CREATE DOMAIN` with every constraint named,
 * up to the first `NOT VALID` one, and `ALTER DOMAIN` for the rest and for the owner.
 */
export const domainStatements = (
  model: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<readonly (AlterDomain | CreateDomain)[], EncodeError> =>
  Effect.gen(function* () {
    const statements: (AlterDomain | CreateDomain)[] = [];
    for (const item of creationOrder(model.domains ?? [])) {
      const { identity } = item;
      if (
        typeof identity?.schema !== "string" ||
        identity.name !== item.name ||
        !isRecord(item.definition)
      ) {
        return yield* refuse(
          "Database model contains a domain identity unsupported by PostgreSQL: a schema and a name equal to the domain name",
        );
      }
      if (!declared.has(identity.schema)) {
        return yield* refuse(
          `Domain ${identity.schema}.${item.name} is in an undeclared namespace ${identity.schema}`,
        );
      }
      const target = { name: item.name, schema: identity.schema };
      const type = fromDataType(item.definition[typeKey]);
      if (Result.isFailure(type)) {
        return yield* refuse(
          `Domain ${identity.schema}.${item.name} has an unsupported base type: ${type.failure.message}`,
        );
      }
      const collation = item.definition[domainCollationKey];
      const collationSchema = item.definition[domainCollationSchemaKey];
      const expression = item.definition[defaultKey];
      const notNull = notNullOf(item);
      const checks = domainChecks(item);
      const firstInvalid = checks.findIndex((check) => check.notValid === true);
      const created = firstInvalid < 0 ? checks : checks.slice(0, firstInvalid);
      const later = firstInvalid < 0 ? [] : checks.slice(firstInvalid);
      const qualifiers: DomainQualifier[] = [
        ...(typeof collation === "string"
          ? [
              {
                _tag: "DomainCollate" as const,
                collation,
                ...(typeof collationSchema === "string" ? { collationSchema } : {}),
              },
            ]
          : []),
        ...(expression === undefined
          ? []
          : [{ _tag: "DomainDefault" as const, expression: expression as unknown as Expression }]),
        ...(notNull === undefined ? [] : [{ _tag: "DomainNotNull" as const, name: notNull.name }]),
        ...created.map((check) => ({
          _tag: "DomainCheck" as const,
          expression: check.expression as unknown as Expression,
          name: check.name,
        })),
      ];
      statements.push({ _tag: "CreateDomain", qualifiers, type: type.success, ...target });
      for (const check of later) {
        statements.push({
          _tag: "AlterDomainAddConstraint",
          constraint: {
            _tag: "DomainCheck",
            expression: check.expression as unknown as Expression,
            name: check.name,
          },
          ...(check.notValid === true ? { notValid: true as const } : {}),
          ...target,
        });
      }
      const owner = domainOwner(item);
      if (owner !== undefined) {
        statements.push({ _tag: "AlterDomainOwner", role: owner, ...target });
      }
    }
    return statements;
  });

/** A group of statements that create one type or domain, with the type names they read. */
export interface CreationGroup<T> {
  readonly items: readonly T[];
  readonly key: string;
  readonly refs: ReadonlySet<string>;
}

/** The type names a statement reads, as `schema.name`. */
export const referencedTypes = (node: unknown, found: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(node)) {
    node.forEach((item) => referencedTypes(item, found));
  } else if (isRecord(node)) {
    if (node["userDefined"] === true && typeof node["name"] === "string") {
      found.add(
        `${typeof node["schema"] === "string" ? node["schema"] : "public"}.${node["name"]}`,
      );
    }
    Object.values(node).forEach((item) => referencedTypes(item, found));
  }
  return found;
};

/**
 * The groups in an order where each follows the groups it reads: types before the domains built
 * on them, and domains before the types that use them. Groups keep their order otherwise.
 */
export const dependencyOrder = <T>(groups: readonly CreationGroup<T>[]): readonly T[] => {
  const byKey = new Map(groups.map((group) => [group.key, group]));
  const placed = new Set<string>();
  const items: T[] = [];
  const place = (group: CreationGroup<T>, path: ReadonlySet<string>): void => {
    if (placed.has(group.key) || path.has(group.key)) {
      return;
    }
    for (const ref of group.refs) {
      const needed = byKey.get(ref);
      if (needed !== undefined) {
        place(needed, new Set([...path, group.key]));
      }
    }
    placed.add(group.key);
    items.push(...group.items);
  };
  groups.forEach((group) => place(group, new Set()));
  return items;
};
