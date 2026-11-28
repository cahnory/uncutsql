import { CodegenError } from "@uncutsql/core";
import type {
  TypeScriptColumn,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import { allocateAlias, renderValueTypes } from "./value-types.ts";

type InsertDomain = "required" | "nullable" | "opaque" | "empty";

// The value renderer has already validated references before this walk.
const insertDomain = (
  value: TypeScriptValueType,
  definitions: ReadonlyMap<string, TypeScriptValueType>,
  brandIdentity?: string,
): InsertDomain => {
  switch (value.kind) {
    case "null":
      return "nullable";
    case "external":
      return "opaque";
    case "named":
      return insertDomain(definitions.get(value.id)!, definitions, brandIdentity);
    case "brand":
      // Conflicting identities intersect on the same canonical unique symbol.
      return brandIdentity === undefined || brandIdentity === value.identity
        ? insertDomain(value.base, definitions, value.identity)
        : "empty";
    case "union": {
      const domains = value.members.map((member) =>
        insertDomain(member, definitions, brandIdentity),
      );
      // A single nullable or opaque member can make the entire insert omittable.
      if (domains.includes("nullable")) {
        return "nullable";
      }
      if (domains.includes("opaque")) {
        return "opaque";
      }
      return domains.includes("required") ? "required" : "empty";
    }
    default:
      return "required";
  }
};

const insertIssues = {
  empty: "its type reduces to never, which Kysely excludes from inserts",
  nullable: "Kysely makes insert types that accept null omittable",
  opaque: "the non-null, non-undefined and non-never domain of an opaque type cannot be proved",
} as const;

const requiredInsertError = (
  { identity }: TypeScriptColumn,
  domain: Exclude<InsertDomain, "required">,
): CodegenError => {
  const { key, table } = identity;
  const name = [table.catalog, table.schema, table.name, key]
    .filter((part) => part !== undefined)
    .map((part) => JSON.stringify(part))
    .join(".");
  const code = `kysely-required-${domain}-insert`;
  const message = `Cannot represent the required insert for ${name} because ${insertIssues[domain]}.`;
  return new CodegenError({
    code,
    diagnostics: [{ code, message, severity: "error", subjects: [{ identity, kind: "column" }] }],
    message,
  });
};

export interface RenderedColumnTypes {
  /** Column type expressions in input order. */
  readonly columns: readonly string[];
  readonly imports: readonly string[];
  readonly namedTypes: readonly string[];
}

/** Render the column types that will share a single output module. */
export const renderColumnTypes = (
  namedTypes: readonly TypeScriptNamedType[],
  columns: readonly TypeScriptColumn[],
  reservedNames: readonly string[] = [],
): RenderedColumnTypes => {
  const reserved = new Set(reservedNames);
  const helpers = {
    ColumnType: allocateAlias("ColumnType", reserved),
    Generated: allocateAlias("Generated", reserved),
    GeneratedAlways: allocateAlias("GeneratedAlways", reserved),
  };
  const valueTypes = columns.flatMap(({ insert, select, update }) => [
    select,
    ...(insert.allowed ? [insert.value] : []),
    ...(update.allowed ? [update.value] : []),
  ]);
  const rendered = renderValueTypes(namedTypes, valueTypes, [...reserved]);
  const definitions = new Map(namedTypes.map(({ id, value }) => [id, value]));
  const values = rendered.values.values();
  const used = new Set<string>();
  const expressions = columns.map((column) => {
    const { insert, update } = column;
    const read = values.next().value!;
    if (!insert.allowed && !update.allowed) {
      used.add(helpers.GeneratedAlways);
      return `${helpers.GeneratedAlways}<${read}>`;
    }

    const input = insert.allowed ? values.next().value! : "never";
    const change = update.allowed ? values.next().value! : "never";
    const omittable = insert.allowed && insert.omission === "allowed";
    if (insert.allowed && !omittable) {
      const domain = insertDomain(insert.value, definitions);
      if (domain !== "required") {
        throw requiredInsertError(column, domain);
      }
    }

    if (read === input && read === change) {
      if (omittable) {
        used.add(helpers.Generated);
        return `${helpers.Generated}<${read}>`;
      }
      return read;
    }
    used.add(helpers.ColumnType);
    return `${helpers.ColumnType}<${read}, ${omittable ? `${input} | undefined` : input}, ${change}>`;
  });

  const specifiers = Object.entries(helpers)
    .filter(([, alias]) => used.has(alias))
    .map(([helper, alias]) => (helper === alias ? helper : `${helper} as ${alias}`));
  return {
    columns: expressions,
    imports: [
      ...rendered.imports,
      ...(specifiers.length ? [`import type { ${specifiers.join(", ")} } from "kysely";`] : []),
    ],
    namedTypes: rendered.namedTypes,
  };
};
