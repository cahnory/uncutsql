import { CodegenError, generatedFileHeader } from "@uncutsql/core";
import type { CodegenDiagnostic } from "@uncutsql/core";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptValueType,
} from "@uncutsql/typescript";

const quote = (text: string) =>
  JSON.stringify(text).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
type Operation = "select" | "insert" | "update";

const fail = (code: string, message: string, subjects: CodegenDiagnostic["subjects"]): never => {
  throw new CodegenError({
    code,
    diagnostics: [{ code, message, severity: "error", subjects }],
    message,
  });
};

export function renderEffectModule(schema: TypeScriptApplicationSchema): string {
  const used = new Set(["Schema", "Brand", "Model"]);
  const allocate = (name: string) => {
    const stem =
      name
        .replace(/[^a-zA-Z0-9_$]/g, "_")
        .replace(/^([a-z])/, (first) => first.toUpperCase())
        .replace(/^\d/, (first) => "_" + first) || "_";
    let alias = stem;
    for (let suffix = 2; used.has(alias); suffix++) {
      alias = stem + "_" + suffix;
    }
    used.add(alias);
    return alias;
  };
  const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
  for (const type of [...schema.namedTypes].sort((a, b) => compare(a.id, b.id))) {
    if (definitions.has(type.id)) {
      fail("effect-duplicate-type", `Duplicate named type ${quote(type.id)}.`, []);
    }
    definitions.set(type.id, { alias: allocate(type.name), value: type.value });
  }

  const declarations: string[] = [];
  const emitted = new Set<string>();
  const visiting = new Set<string>();
  let usesBrand = false;
  function named(id: string, subjects: CodegenDiagnostic["subjects"]): string {
    const definition = definitions.get(id);
    if (!definition) {
      return fail("effect-missing-type", `Unknown named type ${quote(id)}.`, subjects);
    }
    if (visiting.has(id)) {
      return fail("effect-cyclic-type", `Cyclic named type ${quote(id)}.`, subjects);
    }
    if (!emitted.has(id)) {
      visiting.add(id);
      const expression = render(definition.value, subjects);
      declarations.push(declare(definition.alias, expression));
      visiting.delete(id);
      emitted.add(id);
    }
    return definition.alias;
  }
  function render(value: TypeScriptValueType, subjects: CodegenDiagnostic["subjects"]): string {
    switch (value.kind) {
      case "primitive":
        return (
          "Schema." +
          ({ bigint: "BigInt", boolean: "Boolean", number: "Number", string: "String" } as const)[
            value.name
          ]
        );
      case "binary":
        return "Schema.Uint8Array";
      case "date":
        return "Schema.Date";
      case "null":
        return "Schema.Null";
      case "literal": {
        if (typeof value.value === "number" && !Number.isFinite(value.value)) {
          return fail("effect-invalid-literal", "Expected a finite numeric literal.", subjects);
        }
        const literal =
          typeof value.value === "bigint"
            ? value.value + "n"
            : typeof value.value === "string"
              ? quote(value.value)
              : String(value.value);
        return `Schema.Literal(${literal})`;
      }
      case "union":
        return `Schema.Union([${value.members.map((member) => render(member, subjects)).join(", ")}])`;
      case "named":
        return named(value.id, subjects);
      case "brand":
        usesBrand = true;
        return `canonicalBrand(${render(value.base, subjects)}, ${quote(value.identity)})`;
      case "external":
        return fail(
          "effect-opaque-type",
          `No runtime schema for external type ${quote(value.reference.exportName)} from ${quote(value.reference.moduleSpecifier)}. Configure a runtime-representable mapper type.`,
          subjects,
        );
    }
  }
  function declare(alias: string, expr: string) {
    return `export const ${alias} = ${expr};\nexport type ${alias} = typeof ${alias}.Type;`;
  }
  function field(column: TypeScriptColumn, operation: Operation) {
    const subjects = [{ identity: column.identity, kind: "column" }] as const;
    if (operation === "select") {
      return render(column.select, subjects);
    }
    const write = column[operation];
    if (!write.allowed) {
      return "Schema.optionalKey(Schema.Never)";
    }
    const type = render(write.value, subjects);
    return write.omission === "allowed" ? `Schema.optionalKey(${type})` : type;
  }
  const entries: string[] = [];
  const keys = new Set<string>();
  const tables = schema.relations
    .filter((table) => table.status === "mapped")
    .sort((a, b) => compare(a.propertyName, b.propertyName));
  for (const table of tables) {
    if (keys.has(table.propertyName)) {
      fail("effect-duplicate-table", `Duplicate table property ${quote(table.propertyName)}.`, [
        { identity: table.identity, kind: "relation" },
      ]);
    }
    keys.add(table.propertyName);
    const columns = [...table.columns].sort((a, b) => compare(a.propertyName, b.propertyName));
    const names = new Set<string>();
    for (const column of columns) {
      if (names.has(column.propertyName)) {
        fail(
          "effect-duplicate-column",
          `Duplicate column property ${quote(column.propertyName)}.`,
          [{ identity: column.identity, kind: "column" }],
        );
      }
      names.add(column.propertyName);
    }
    const alias = allocate(table.propertyName);
    const fields = columns.map(
      (column) =>
        `  [${quote(column.propertyName)}]: sqlField(${field(column, "select")}, ${field(column, "insert")}, ${field(column, "update")}),`,
    );
    declarations.push(
      [
        `export class ${alias} extends Model.Class<${alias}>(${quote(table.propertyName)})({`,
        ...fields,
        "}) {}",
      ].join("\n"),
    );
    entries.push(`  [${quote(table.propertyName)}]: ${alias},`);
  }
  for (const id of definitions.keys()) {
    named(id, []);
  }
  return (
    [
      generatedFileHeader,
      ...(schema.namedTypes.length || tables.some((table) => table.columns.length)
        ? ['import { Schema } from "effect";']
        : []),
      ...(tables.length ? ['import { Model } from "effect/schema";'] : []),
      ...(usesBrand
        ? [
            'import type { Brand } from "@uncutsql/typescript";',
            'const canonicalBrand = <S extends Schema.Constraint, const Id extends string>(base: S, _id: Id) =>\n  Schema.refine((_value: S["Type"]): _value is Brand<S["Type"], Id> => true)(base);',
          ]
        : []),
      ...(tables.some((table) => table.columns.length)
        ? [
            "const sqlField = <S extends Schema.Top, I extends Schema.Top, U extends Schema.Top>(select: S, insert: I, update: U) =>\n  Model.Field({ select, insert, update, json: select, jsonCreate: insert, jsonUpdate: update });",
          ]
        : []),
      ...declarations,
      ["export const tables = {", ...entries, "} as const;"].join("\n"),
    ].join("\n\n") + "\n"
  );
}
