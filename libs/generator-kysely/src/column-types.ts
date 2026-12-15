import { Result } from "effect";
import ts from "typescript";

import { CodegenError } from "@uncutsql/core";
import {
  allocateAlias,
  foldNonFiniteBrands,
  renderValueTypes,
  typeImport,
  union,
  withoutLimits,
} from "@uncutsql/typescript";
import type {
  TypeScriptBrandProperty,
  TypeScriptColumn,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

const { factory } = ts;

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
    // Arrays and objects are non-null values even when their contents are nullable.
    default:
      return "required";
  }
};

// Values are equal when they render to the same type in one module.
const sameValue = (a: TypeScriptValueType, b: TypeScriptValueType): boolean => {
  switch (a.kind) {
    case "binary":
    case "date":
    case "null":
      return a.kind === b.kind;
    case "primitive":
      return b.kind === "primitive" && a.name === b.name;
    case "literal":
      return b.kind === "literal" && Object.is(a.value, b.value);
    case "named":
      return b.kind === "named" && a.id === b.id;
    case "brand":
      return b.kind === "brand" && a.identity === b.identity && sameValue(a.base, b.base);
    case "external":
      return (
        b.kind === "external" &&
        a.reference.exportName === b.reference.exportName &&
        a.reference.moduleSpecifier === b.reference.moduleSpecifier
      );
    case "array":
      return b.kind === "array" && sameValue(a.element, b.element);
    case "object":
      return (
        b.kind === "object" &&
        a.properties.length === b.properties.length &&
        a.properties.every(
          ({ name, value }, index) =>
            name === b.properties[index]!.name && sameValue(value, b.properties[index]!.value),
        )
      );
    case "union":
      return (
        b.kind === "union" &&
        a.members.length === b.members.length &&
        a.members.every((member, index) => sameValue(member, b.members[index]!))
      );
    // `renderColumnTypes` removes limits before comparing.
    case "limited":
      return false;
  }
};

/**
 * Limits and a brand's `nonFinite` do not change a TypeScript type, so they must not tell
 * operations apart.
 */
const typeOnly = (
  column: TypeScriptColumn,
  fold: (value: TypeScriptValueType) => TypeScriptValueType,
): TypeScriptColumn => {
  const { insert, select, update } = column;
  const strip = (value: TypeScriptValueType) => fold(withoutLimits(value));
  return {
    ...column,
    insert: insert.allowed ? { ...insert, value: strip(insert.value) } : insert,
    select: strip(select),
    update: update.allowed ? { ...update, value: strip(update.value) } : update,
  };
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
  /** Column type nodes in input order. */
  readonly columns: readonly ts.TypeNode[];
  /** The imports, then the statements that give the module `Brand` when a column is branded. */
  readonly imports: readonly ts.Statement[];
  readonly namedTypes: readonly ts.TypeAliasDeclaration[];
}

/** Render the column types that will share a single output module. */
export const renderColumnTypes = (
  mappedTypes: readonly TypeScriptNamedType[],
  mappedColumns: readonly TypeScriptColumn[],
  brand: TypeScriptBrandProperty,
  reservedNames: readonly string[] = [],
): Result.Result<RenderedColumnTypes, CodegenError> =>
  Result.gen(function* () {
    const namedTypes = mappedTypes.map((type) => ({ ...type, value: withoutLimits(type.value) }));
    const fold = foldNonFiniteBrands(namedTypes);
    const columns = mappedColumns.map((column) => typeOnly(column, fold));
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
    const rendered = yield* renderValueTypes(namedTypes, valueTypes, brand, [...reserved]);
    const definitions = new Map(namedTypes.map(({ id, value }) => [id, value]));
    const values = rendered.values.values();
    const used = new Set<string>();
    const helper = (name: keyof typeof helpers, args: readonly ts.TypeNode[]) => {
      used.add(helpers[name]);
      return factory.createTypeReferenceNode(helpers[name], args);
    };
    const never = () => factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword);
    const expressions: ts.TypeNode[] = [];
    for (const column of columns) {
      const { insert, select, update } = column;
      const read = values.next().value!;
      if (!insert.allowed && !update.allowed) {
        expressions.push(helper("GeneratedAlways", [read]));
        continue;
      }

      const input = insert.allowed ? values.next().value! : never();
      const change = update.allowed ? values.next().value! : never();
      const omittable = insert.allowed && insert.omission === "allowed";
      if (insert.allowed && !omittable) {
        const domain = insertDomain(insert.value, definitions);
        if (domain !== "required") {
          return yield* Result.fail(requiredInsertError(column, domain));
        }
      }

      if (
        insert.allowed &&
        update.allowed &&
        sameValue(select, insert.value) &&
        sameValue(select, update.value)
      ) {
        expressions.push(omittable ? helper("Generated", [read]) : read);
        continue;
      }
      expressions.push(
        helper("ColumnType", [
          read,
          omittable
            ? union([input, factory.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword)])
            : input,
          change,
        ]),
      );
    }

    const bindings = Object.entries(helpers)
      .filter(([, alias]) => used.has(alias))
      .map(([name, alias]) => ({ alias, name }));
    return {
      columns: expressions,
      imports: [
        ...rendered.imports,
        ...(bindings.length ? [typeImport("kysely", bindings)] : []),
        ...rendered.brand,
      ],
      namedTypes: rendered.namedTypes,
    };
  });
