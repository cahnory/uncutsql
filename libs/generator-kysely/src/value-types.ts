import { CodegenError } from "@uncutsql/core";
import type {
  TypeScriptImportReference,
  TypeScriptNamedType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

const brandImport: TypeScriptImportReference = {
  exportName: "Brand",
  moduleSpecifier: "@uncutsql/typescript",
};

export const quote = (value: string): string =>
  JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

const importKey = ({ exportName, moduleSpecifier }: TypeScriptImportReference): string =>
  JSON.stringify([moduleSpecifier, exportName]);

// Compare UTF-16 code units so allocation is independent of the host locale.
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const allocateAlias = (suggestion: string, used: Set<string>): string => {
  // Uppercase or prefix the first character to avoid TypeScript keywords.
  const base = (suggestion.replace(/[^a-zA-Z0-9_$]/g, "_") || "_")
    .replace(/^[a-z]/, (first) => first.toUpperCase())
    .replace(/^\d/, "_$&");
  let alias = base;
  for (let suffix = 2; used.has(alias); suffix++) {
    alias = `${base}_${suffix}`;
  }
  used.add(alias);
  return alias;
};

const collectImports = (
  value: TypeScriptValueType,
  imports: Map<string, TypeScriptImportReference>,
): void => {
  switch (value.kind) {
    case "brand":
      imports.set(importKey(brandImport), brandImport);
      collectImports(value.base, imports);
      break;
    case "external":
      imports.set(importKey(value.reference), value.reference);
      break;
    case "union":
      for (const member of value.members) {
        collectImports(member, imports);
      }
      break;
  }
};

const renderLiteral = (value: bigint | boolean | number | string): string => {
  switch (typeof value) {
    case "bigint":
      return `${value}n`;
    case "boolean":
      return String(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new CodegenError({
          code: "invalid-typescript-literal",
          message: "A TypeScript numeric literal must be finite.",
        });
      }
      return Object.is(value, -0) ? "-0" : String(value);
    case "string":
      return quote(value);
  }
};

export interface RenderedValueTypes {
  readonly imports: readonly string[];
  readonly namedTypes: readonly string[];
  /** Type expressions in the order of the supplied values. */
  readonly values: readonly string[];
}

/** Render mapped values with all declarations sharing one type namespace. */
export const renderValueTypes = (
  namedTypes: readonly TypeScriptNamedType[],
  values: readonly TypeScriptValueType[],
  reservedNames: readonly string[] = [],
): RenderedValueTypes => {
  const used = new Set(["Date", "Uint8Array", ...reservedNames]);
  const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
  for (const { id, name, value } of [...namedTypes].sort((a, b) => compare(a.id, b.id))) {
    if (definitions.has(id)) {
      throw new CodegenError({
        code: "duplicate-typescript-type",
        message: `Duplicate TypeScript named type ID ${quote(id)}.`,
      });
    }
    definitions.set(id, { alias: allocateAlias(name, used), value });
  }

  const references = new Map<string, TypeScriptImportReference>();
  for (const { value } of definitions.values()) {
    collectImports(value, references);
  }
  for (const value of values) {
    collectImports(value, references);
  }

  const importAliases = new Map<string, string>();
  const imports = [...references]
    .sort(([a], [b]) => compare(a, b))
    .map(([key, { exportName, moduleSpecifier }]) => {
      const alias = allocateAlias(exportName, used);
      importAliases.set(key, alias);
      const member = /^[a-zA-Z_$][\w$]*$/.test(exportName) ? exportName : quote(exportName);
      const specifier = member === alias ? member : `${member} as ${alias}`;
      return `import type { ${specifier} } from ${quote(moduleSpecifier)};`;
    });

  const declarations = new Map<string, string>();
  const visiting = new Set<string>();

  function renderNamedType(id: string): string {
    const definition = definitions.get(id);
    if (!definition) {
      throw new CodegenError({
        code: "missing-typescript-type",
        message: `Unknown TypeScript named type ID ${quote(id)}.`,
      });
    }
    if (visiting.has(id)) {
      throw new CodegenError({
        code: "cyclic-typescript-type",
        message: `Cyclic TypeScript named type reference to ${quote(id)}.`,
      });
    }
    if (!declarations.has(id)) {
      visiting.add(id);
      const expression = renderValue(definition.value);
      declarations.set(id, `export type ${definition.alias} = ${expression};`);
      visiting.delete(id);
    }
    return definition.alias;
  }

  function renderValue(value: TypeScriptValueType): string {
    switch (value.kind) {
      case "binary":
      case "date":
      case "primitive":
        return value.name;
      case "brand":
        return `${importAliases.get(importKey(brandImport))!}<${renderValue(value.base)}, ${quote(value.identity)}>`;
      case "external":
        return importAliases.get(importKey(value.reference))!;
      case "literal":
        return renderLiteral(value.value);
      case "named":
        return renderNamedType(value.id);
      case "null":
        return "null";
      case "union":
        return value.members.map(renderValue).join(" | ");
    }
    throw new CodegenError({
      code: "unsupported-typescript-value",
      message: "Unsupported TypeScript value kind.",
    });
  }

  return {
    imports,
    namedTypes: [...definitions.keys()].map((id) => {
      renderNamedType(id);
      return declarations.get(id)!;
    }),
    values: values.map(renderValue),
  };
};
