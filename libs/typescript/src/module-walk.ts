import { Result } from "effect";
import ts from "typescript";

import type { CodegenDiagnostic, CodegenError } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { diagnosticError } from "./diagnostics.ts";
import type { TypeScriptApplicationSchema, TypeScriptColumn, TypeScriptTable } from "./schema.ts";
import type { TypeScriptValueType } from "./schema.ts";
import { allocateAlias, quote } from "./value-types.ts";

type Subjects = CodegenDiagnostic["subjects"];
type Rendered<A> = Result.Result<A, CodegenError>;

export interface MappedModuleWalkOptions {
  /** Statements declaring a named type under its alias. */
  readonly declareNamed: (alias: string, rendered: ts.Expression) => ts.Statement[];
  /** Diagnostic code prefix: `${prefix}-duplicate-type`, `-missing-type`, `-cyclic-type`, `-duplicate-table`, `-duplicate-column`. */
  readonly prefix: string;
  /** Statements declaring a mapped table; `columns` are sorted by property name. */
  readonly renderTable: (
    table: {
      readonly alias: string;
      readonly columns: readonly TypeScriptColumn[];
      readonly table: TypeScriptTable;
    },
    render: (value: TypeScriptValueType, subjects: Subjects) => Rendered<ts.Expression>,
  ) => Rendered<ts.Statement[]>;
  /**
   * Render one value. `render` recurses (with the same subjects); the walk resolves `named`
   * values itself, so this callback never receives one.
   */
  readonly renderValue: (
    value: Exclude<TypeScriptValueType, { readonly kind: "named" }>,
    subjects: Subjects,
    render: (value: TypeScriptValueType) => Rendered<ts.Expression>,
  ) => Rendered<ts.Expression>;
  /** Names the generated module already uses; aliases never collide with them. */
  readonly reserved: Iterable<string>;
  readonly schema: TypeScriptApplicationSchema;
}

export interface MappedModuleWalk {
  /** Statement groups: each named type before the table that first uses it, unused ones last. */
  readonly declarations: readonly (readonly ts.Statement[])[];
  /** Mapped tables sorted by property name, with their aliases. */
  readonly tables: readonly { readonly alias: string; readonly table: TypeScriptTable }[];
}

/** Walk the named types and mapped tables of a schema in deterministic order. */
export const walkMappedModule = (options: MappedModuleWalkOptions): Rendered<MappedModuleWalk> =>
  Result.gen(function* () {
    const { prefix, schema } = options;
    const used = new Set(options.reserved);
    const definitions = new Map<string, { alias: string; value: TypeScriptValueType }>();
    for (const type of [...schema.namedTypes].sort((a, b) => compareCodePoints(a.id, b.id))) {
      if (definitions.has(type.id)) {
        return yield* Result.fail(
          diagnosticError(
            `${prefix}-duplicate-type`,
            `Duplicate named type ${quote(type.id)}.`,
            [],
          ),
        );
      }
      definitions.set(type.id, { alias: allocateAlias(type.name, used), value: type.value });
    }

    const declarations: ts.Statement[][] = [];
    const emitted = new Set<string>();
    const visiting = new Set<string>();
    const named = (id: string, subjects: Subjects): Rendered<ts.Identifier> =>
      Result.gen(function* () {
        const definition = definitions.get(id);
        if (!definition) {
          return yield* Result.fail(
            diagnosticError(`${prefix}-missing-type`, `Unknown named type ${quote(id)}.`, subjects),
          );
        }
        if (visiting.has(id)) {
          return yield* Result.fail(
            diagnosticError(`${prefix}-cyclic-type`, `Cyclic named type ${quote(id)}.`, subjects),
          );
        }
        if (!emitted.has(id)) {
          visiting.add(id);
          const rendered = yield* render(definition.value, subjects);
          declarations.push(options.declareNamed(definition.alias, rendered));
          visiting.delete(id);
          emitted.add(id);
        }
        return ts.factory.createIdentifier(definition.alias);
      });
    const render = (value: TypeScriptValueType, subjects: Subjects): Rendered<ts.Expression> =>
      value.kind === "named"
        ? named(value.id, subjects)
        : options.renderValue(value, subjects, (inner) => render(inner, subjects));

    const tables: { alias: string; table: TypeScriptTable }[] = [];
    const keys = new Set<string>();
    const mapped = schema.relations
      .filter((table) => table.status === "mapped")
      .sort((a, b) => compareCodePoints(a.propertyName, b.propertyName));
    for (const table of mapped) {
      if (keys.has(table.propertyName)) {
        return yield* Result.fail(
          diagnosticError(
            `${prefix}-duplicate-table`,
            `Duplicate table property ${quote(table.propertyName)}.`,
            [{ identity: table.identity, kind: "relation" }],
          ),
        );
      }
      keys.add(table.propertyName);
      const columns = [...table.columns].sort((a, b) =>
        compareCodePoints(a.propertyName, b.propertyName),
      );
      const names = new Set<string>();
      for (const column of columns) {
        if (names.has(column.propertyName)) {
          return yield* Result.fail(
            diagnosticError(
              `${prefix}-duplicate-column`,
              `Duplicate column property ${quote(column.propertyName)}.`,
              [{ identity: column.identity, kind: "column" }],
            ),
          );
        }
        names.add(column.propertyName);
      }
      const alias = allocateAlias(table.propertyName, used);
      declarations.push(yield* options.renderTable({ alias, columns, table }, render));
      tables.push({ alias, table });
    }
    for (const id of definitions.keys()) {
      yield* named(id, []);
    }
    return { declarations, tables };
  });
