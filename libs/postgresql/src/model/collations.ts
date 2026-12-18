// Collations (ADR 0057 Decision 8): the model of a `CREATE COLLATION`, the one resolver of a
// `COLLATE` name, and the users of a collation. The definition of a collation holds the
// properties that are not PostgreSQL's defaults: `provider` (`icu` or `builtin`, absent for libc),
// `locale` (icu and builtin) or `lcCollate` and `lcCtype` (libc), `deterministic: false`, `rules`,
// `version`, `owner`, and `from` for a copy of a collation the replay does not know.
import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseCollation, DatabaseSchema, TableIdentity } from "@uncutsql/core";
import type { Constraint } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import { isOwnerWord } from "../codecs/alter-table.ts";
import type {
  AlterCollationOwner,
  CollationName,
  CollationOption,
  CreateCollation,
  CreateCollationFrom,
} from "../codecs/create-collation.ts";
import {
  domainCollationKey,
  domainCollationSchemaKey,
  rangeCollationKey,
} from "./collation-keys.ts";
import { collateKind } from "./constraints.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { memberOfKey, relationIdentity } from "./identity.ts";
import { mapChildren } from "./query-nodes.ts";
import { collatable } from "./type-resolution.ts";

/** A problem of a collation statement; `code` is the diagnostic code. */
export interface CollationProblem {
  readonly code: string;
  readonly message: string;
}

type Definition = DatabaseCollation["definition"];

/** The collations PostgreSQL 18 provides in every database (`pg_catalog`), and what they are. */
const predefinedCollations: ReadonlyMap<string, Definition | undefined> = new Map([
  ["C", { lcCollate: "C", lcCtype: "C" }],
  ["POSIX", { lcCollate: "POSIX", lcCtype: "POSIX" }],
  // The database default has no properties a copy can take.
  ["default", undefined],
  ["pg_c_utf8", { locale: "C.UTF-8", provider: "builtin" }],
  ["pg_unicode_fast", { locale: "PG_UNICODE_FAST", provider: "builtin" }],
  ["ucs_basic", { locale: "C", provider: "builtin" }],
  ["unicode", { locale: "und", provider: "icu" }],
]);

/** The key of a collation in the replay. */
const collationKey = (schema: string | undefined, name: string): string =>
  tableKey(relationIdentity(schema, name));

/** What a `COLLATE` name resolves to (planning decision D7). */
export type CollationResolution =
  | { readonly collation: DatabaseCollation; readonly kind: "declared" }
  | { readonly kind: "host" }
  | { readonly kind: "predefined"; readonly name: string }
  | { readonly kind: "undeclared"; readonly message: string };

/** The collations and the schemas the replay manages. */
export interface CollationScope {
  readonly collations: ReadonlyMap<string, DatabaseCollation>;
  readonly schemas: { readonly has: (name: string) => boolean };
}

/** A written `[schema.]collation`. */
export interface CollationReference {
  readonly collation?: string | undefined;
  readonly collationSchema?: string | undefined;
}

/** The written form of a collation name, as PostgreSQL's messages print it. */
export const collationLabel = (schema: string | undefined, name: string): string =>
  schema === undefined ? name : `${schema}.${name}`;

/**
 * The one resolver of a `COLLATE` name. A declared collation, or a predefined one, or a host
 * collation (the libc and ICU ones `initdb` imports) that is recorded as written and not checked;
 * a name qualified with a managed schema must be declared.
 */
export const resolveCollation = (
  name: string,
  schema: string | undefined,
  scope: CollationScope,
): CollationResolution => {
  if (schema === undefined || schema === "pg_catalog") {
    if (predefinedCollations.has(name)) {
      return { kind: "predefined", name };
    }
    if (schema === undefined) {
      const declared = scope.collations.get(collationKey(undefined, name));
      return declared === undefined ? { kind: "host" } : { collation: declared, kind: "declared" };
    }
    return { kind: "host" };
  }
  if (!scope.schemas.has(schema)) {
    return { kind: "host" };
  }
  const declared = scope.collations.get(collationKey(schema, name));
  return declared === undefined
    ? {
        kind: "undeclared",
        message: `collation ${JSON.stringify(collationLabel(schema, name))} for encoding "UTF8" does not exist`,
      }
    : { collation: declared, kind: "declared" };
};

/** The `Collate` entry of a column that names `reference`: none for an absent collation. */
export const collateEntries = (reference: CollationReference | undefined): readonly Constraint[] =>
  reference?.collation === undefined
    ? []
    : [
        {
          kind: collateKind,
          properties: {
            collation: reference.collation,
            ...(reference.collationSchema === undefined
              ? {}
              : { collationSchema: reference.collationSchema }),
          },
        },
      ];

/**
 * What PostgreSQL refuses in `COLLATE` on a value of `type`: a type with no collation is
 * `InvalidDataType` (42804), by the collatable flag of the catalog.
 */
export const collatableProblem = (
  type: DataType | null | undefined,
): CollationProblem | undefined => {
  if (type === null || type === undefined || collatable(type) !== false) {
    return undefined;
  }
  const { modifiers: _modifiers, ...bare } = type;
  return {
    code: "InvalidDataType",
    message: `collations are not supported by type ${dataTypeLabel(bare as DataType)}`,
  };
};

/** The problem of a `COLLATE` name that resolves to nothing, or `undefined`. */
export const collationProblem = (
  reference: CollationReference,
  scope: CollationScope,
): CollationProblem | undefined => {
  if (reference.collation === undefined) {
    return undefined;
  }
  const found = resolveCollation(reference.collation, reference.collationSchema, scope);
  return found.kind === "undeclared"
    ? { code: "UndeclaredCollation", message: found.message }
    : undefined;
};

const optionValue = (options: readonly CollationOption[], name: CollationOption["name"]) =>
  options.find((item) => item.name === name)?.value;

const builtinLocales: Readonly<Record<string, string>> = {
  C: "C",
  "C.UTF-8": "C.UTF-8",
  "C.UTF8": "C.UTF-8",
  PG_UNICODE_FAST: "PG_UNICODE_FAST",
};

const invalid = (message: string): { readonly problem: CollationProblem } => ({
  problem: { code: "IncompatibleChange", message },
});

/** The definition of `CREATE COLLATION name (…)`, or the refusal of PostgreSQL. */
const optionsDefinition = (
  options: readonly CollationOption[],
): { readonly definition: Definition } | { readonly problem: CollationProblem } => {
  const locale = optionValue(options, "LOCALE");
  const lcCollate = optionValue(options, "LC_COLLATE");
  const lcCtype = optionValue(options, "LC_CTYPE");
  if (locale !== undefined && (lcCollate !== undefined || lcCtype !== undefined)) {
    return invalid("conflicting or redundant options");
  }
  const written = optionValue(options, "PROVIDER");
  const provider = typeof written === "string" ? written.toLowerCase() : "libc";
  if (provider !== "libc" && provider !== "icu" && provider !== "builtin") {
    return invalid(`unrecognized collation provider: ${String(written)}`);
  }
  const rules = optionValue(options, "RULES");
  const version = optionValue(options, "VERSION");
  const deterministic = optionValue(options, "DETERMINISTIC");
  let place: Definition;
  if (provider === "libc") {
    const collate = lcCollate ?? locale;
    const ctype = lcCtype ?? locale;
    if (typeof collate !== "string") {
      return invalid('parameter "lc_collate" must be specified');
    }
    if (typeof ctype !== "string") {
      return invalid('parameter "lc_ctype" must be specified');
    }
    place = { lcCollate: collate, lcCtype: ctype };
  } else {
    if (typeof locale !== "string") {
      return invalid('parameter "locale" must be specified');
    }
    if (provider === "builtin") {
      const canonical = Object.hasOwn(builtinLocales, locale) ? builtinLocales[locale] : undefined;
      if (canonical === undefined) {
        return invalid(`invalid locale name ${JSON.stringify(locale)} for builtin provider`);
      }
      place = { locale: canonical, provider };
    } else {
      place = { locale, provider };
    }
  }
  if (deterministic === false && provider !== "icu") {
    return invalid("nondeterministic collations not supported with this provider");
  }
  if (rules !== undefined && provider !== "icu") {
    return invalid("ICU rules cannot be specified unless locale provider is ICU");
  }
  return {
    definition: {
      ...place,
      ...(deterministic === false ? { deterministic: false } : {}),
      ...(typeof rules === "string" ? { rules } : {}),
      ...(typeof version === "string" ? { version } : {}),
    },
  };
};

/** The identity of a collation statement's target. */
export const collationIdentity = ({ name, schema }: CollationName): TableIdentity =>
  relationIdentity(schema, name);

/** The definition of `CREATE COLLATION name FROM source`: the source's properties at the statement. */
const fromDefinition = (
  statement: CreateCollationFrom,
  scope: CollationScope,
): { readonly definition: Definition } | { readonly problem: CollationProblem } => {
  const { from } = statement;
  const found = resolveCollation(from.name, from.schema, scope);
  switch (found.kind) {
    case "declared": {
      const { owner: _owner, version: _version, ...copied } = found.collation.definition;
      return { definition: copied };
    }
    case "predefined": {
      const definition = predefinedCollations.get(found.name);
      return definition === undefined
        ? invalid(`collation ${JSON.stringify(found.name)} cannot be copied`)
        : { definition };
    }
    case "undeclared":
      return { problem: { code: "UndeclaredCollation", message: found.message } };
    case "host":
      // The properties of a collation the host provides are not known: the copy records its source.
      return {
        definition: {
          from: from.name,
          ...(from.schema === undefined ? {} : { fromSchema: from.schema }),
        },
      };
  }
};

/** The model of a `CREATE COLLATION` statement, or its problem. */
export const collationModel = (
  statement: CreateCollation | CreateCollationFrom,
  scope: CollationScope,
): { readonly collation: DatabaseCollation } | { readonly problem: CollationProblem } => {
  const made =
    statement._tag === "CreateCollation"
      ? optionsDefinition(statement.options)
      : fromDefinition(statement, scope);
  if ("problem" in made) {
    return made;
  }
  const identity = collationIdentity(statement);
  return { collation: { definition: made.definition, identity, name: identity.name } };
};

/** The collation with `owner` recorded: an owner word is the running role, which is no property. */
export const ownedCollation = (collation: DatabaseCollation, role: string): DatabaseCollation => {
  const { owner: _owner, ...rest } = collation.definition;
  return {
    ...collation,
    definition: isOwnerWord(role) ? rest : { ...rest, owner: role },
  };
};

/** The collation moved or renamed to `identity`. */
export const movedCollation = (
  collation: DatabaseCollation,
  identity: TableIdentity,
): DatabaseCollation => ({ ...collation, identity, name: identity.name });

/** `collations` in canonical order, by key. */
export const orderCollations = (
  collations: readonly DatabaseCollation[],
): readonly DatabaseCollation[] =>
  collations.toSorted((left, right) =>
    compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
  );

/** `collation` written: where the PostgreSQL message and the user name it. */
const nameOf = (identity: TableIdentity): string => `${identity.schema}.${identity.name}`;

/**
 * Where the objects `schema` holds use the collation `target`: a `COLLATE` written in a column,
 * attribute, index term, partition key or expression, the `COLLATE` of a domain and the
 * `collation` option of a range type. An unqualified name is the predefined collation of that
 * name or one of `public`.
 */

export const collationUsers = (
  target: TableIdentity,
  schema: Pick<DatabaseSchema, "tables" | "types" | "views" | "domains">,
): readonly string[] => {
  const users: string[] = [];
  const uses = (name: unknown, written: unknown): boolean =>
    name === target.name &&
    (written === undefined
      ? target.schema === "public" && !predefinedCollations.has(target.name)
      : written === target.schema);
  const walk = (node: unknown, place: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, place));
    } else if (isRecord(node)) {
      const properties = node["properties"];
      if (
        (node["_tag"] === "CollateExpression" && uses(node["collation"], node["schema"])) ||
        (node["kind"] === "Collate" &&
          isRecord(properties) &&
          uses(properties["collation"], properties["collationSchema"])) ||
        (node["_tag"] === undefined &&
          node["kind"] !== "Collate" &&
          uses(node["collation"], node["collationSchema"]))
      ) {
        users.push(place);
        return;
      }
      Object.values(node).forEach((item) => walk(item, place));
    }
  };
  for (const table of schema.tables) {
    walk(table, `table ${nameOf(table.identity)}`);
  }
  for (const domain of schema.domains ?? []) {
    const place = `domain ${nameOf(domain.identity)}`;
    if (uses(domain.definition[domainCollationKey], domain.definition[domainCollationSchemaKey])) {
      users.push(place);
    } else {
      walk(domain.definition, place);
    }
  }
  for (const type of schema.types ?? []) {
    const place = `type ${nameOf(type.identity)}`;
    const range = type.definition[rangeCollationKey];
    if (isRecord(range) && uses(range["name"], range["schema"])) {
      users.push(place);
    } else {
      walk(type.definition, place);
    }
  }
  for (const view of schema.views ?? []) {
    walk(view, `view ${nameOf(view.identity)}`);
  }
  return [...new Set(users)];
};

/**
 * `node` with every unqualified use of a collation of `public` named in `names` qualified by
 * `schema`, in each form that `collationUsers` reads, for `ALTER SCHEMA public RENAME TO`: an
 * unqualified name that is not predefined is one of `public`. The same object where nothing changes.
 */
export const qualifyPublicCollations = (
  node: unknown,
  names: ReadonlySet<string>,
  schema: string,
): unknown => {
  const unqualified = (name: unknown, written: unknown) =>
    written === undefined &&
    typeof name === "string" &&
    names.has(name) &&
    !predefinedCollations.has(name);
  const walk = (value: unknown): unknown => {
    const next = mapChildren(value, walk);
    if (!isRecord(next)) {
      return next;
    }
    if (next["_tag"] === "CollateExpression") {
      return unqualified(next["collation"], next["schema"]) ? { ...next, schema } : next;
    }
    if (next["_tag"] === undefined && unqualified(next["collation"], next["collationSchema"])) {
      return { ...next, collationSchema: schema };
    }
    if (unqualified(next[domainCollationKey], next[domainCollationSchemaKey])) {
      return { ...next, [domainCollationSchemaKey]: schema };
    }
    const range = next[rangeCollationKey];
    return isRecord(range) && unqualified(range["name"], range["schema"])
      ? { ...next, [rangeCollationKey]: { ...range, schema } }
      : next;
  };
  return walk(node);
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const known = [
  "deterministic",
  "from",
  "fromSchema",
  "lcCollate",
  "lcCtype",
  "locale",
  memberOfKey,
  "owner",
  "provider",
  "rules",
  "version",
];

/** The `CREATE COLLATION` statements of a model, ordered by key, and the `ALTER … OWNER TO`. */
export const collationStatements = (
  model: DatabaseSchema,
  declared: ReadonlySet<string>,
): Effect.Effect<
  readonly (CreateCollation | CreateCollationFrom | AlterCollationOwner)[],
  EncodeError
> =>
  Effect.gen(function* () {
    const collations: unknown = model.collations ?? [];
    if (!Array.isArray(collations) || !collations.every(isRecord)) {
      return yield* refuse("Database model contains malformed collations");
    }
    const statements: (CreateCollation | CreateCollationFrom | AlterCollationOwner)[] = [];
    for (const item of orderCollations(model.collations ?? [])) {
      const identity: unknown = item.identity;
      if (
        !isRecord(identity) ||
        identity["catalog"] !== undefined ||
        typeof identity["schema"] !== "string" ||
        typeof item.name !== "string" ||
        identity["name"] !== item.name ||
        !isRecord(item.definition)
      ) {
        return yield* refuse(
          "Database model contains a collation identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the collation name",
        );
      }
      if (!declared.has(identity["schema"])) {
        return yield* refuse(
          `Collation ${identity["schema"]}.${item.name} is in an undeclared namespace ${identity["schema"]}`,
        );
      }
      const label = `${identity["schema"]}.${item.name}`;
      const { definition } = item;
      if (Object.keys(definition).some((key) => !known.includes(key))) {
        return yield* refuse(`Collation ${label} has a definition PostgreSQL does not write`);
      }
      const target = { name: item.name, schema: identity["schema"] };
      const text = (key: string): string | undefined => {
        const value = definition[key];
        return typeof value === "string" && value !== "" ? value : undefined;
      };
      if (definition["from"] !== undefined) {
        const source = text("from");
        const fromSchema = definition["fromSchema"] === undefined ? undefined : text("fromSchema");
        if (
          source === undefined ||
          (definition["fromSchema"] !== undefined && fromSchema === undefined) ||
          Object.keys(definition).some((key) => !["from", "fromSchema", "owner"].includes(key))
        ) {
          return yield* refuse(`Collation ${label} has a malformed definition`);
        }
        statements.push({
          _tag: "CreateCollationFrom",
          from: { name: source, ...(fromSchema === undefined ? {} : { schema: fromSchema }) },
          ifNotExists: false,
          ...target,
        });
      } else {
        const options: CollationOption[] = [];
        const provider = definition["provider"];
        if (provider !== undefined && provider !== "icu" && provider !== "builtin") {
          return yield* refuse(`Collation ${label} has the unknown provider ${String(provider)}`);
        }
        if (provider !== undefined) {
          options.push({ name: "PROVIDER", value: provider });
        }
        const locale = text("locale");
        const collate = text("lcCollate");
        const ctype = text("lcCtype");
        if (
          provider === undefined
            ? collate === undefined || ctype === undefined
            : locale === undefined
        ) {
          return yield* refuse(`Collation ${label} has no locale`);
        }
        if (provider === undefined) {
          options.push(
            { name: "LC_COLLATE", value: collate! },
            { name: "LC_CTYPE", value: ctype! },
          );
        } else {
          options.push({ name: "LOCALE", value: locale! });
        }
        if (definition["deterministic"] !== undefined) {
          if (definition["deterministic"] !== false) {
            return yield* refuse(`Collation ${label} has a malformed definition`);
          }
          options.push({ name: "DETERMINISTIC", value: false });
        }
        for (const [key, name] of [
          ["rules", "RULES"],
          ["version", "VERSION"],
        ] as const) {
          if (definition[key] !== undefined) {
            const value = text(key);
            if (value === undefined) {
              return yield* refuse(`Collation ${label} has a malformed definition`);
            }
            options.push({ name, value });
          }
        }
        statements.push({ _tag: "CreateCollation", ifNotExists: false, options, ...target });
      }
      if (definition["owner"] !== undefined) {
        const owner = text("owner");
        if (owner === undefined || isOwnerWord(owner)) {
          return yield* refuse(`Collation ${label} has a malformed owner`);
        }
        statements.push({ _tag: "AlterCollationOwner", role: owner, ...target });
      }
    }
    return statements;
  });

/** The `COLLATE` clauses of an expression, in reading order. */
export const collateExpressions = (
  node: unknown,
  found: { readonly collation: string; readonly schema?: string }[] = [],
): readonly { readonly collation: string; readonly schema?: string }[] => {
  if (Array.isArray(node)) {
    node.forEach((item) => collateExpressions(item, found));
  } else if (isRecord(node)) {
    if (node["_tag"] === "CollateExpression" && typeof node["collation"] === "string") {
      found.push({
        collation: node["collation"],
        ...(typeof node["schema"] === "string" ? { schema: node["schema"] } : {}),
      });
    }
    Object.values(node).forEach((item) => collateExpressions(item, found));
  }
  return found;
};
