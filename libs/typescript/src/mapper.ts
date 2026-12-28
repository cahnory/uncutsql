import { Effect, Equal, Result, Schema } from "effect";
import ts from "typescript";

import { CodegenError, relationIdentitySchema } from "@uncutsql/core";
import type { MapperPlugin, SemanticDatabaseSchema } from "@uncutsql/core";

import { applyTypeScriptBrands } from "./brand-mapping.ts";
import { printNode } from "./print.ts";
import { decodeTypeScriptMapperOptions, resolveTypeScriptProfile } from "./profile.ts";
import type { TypeScriptMapperOptions } from "./profile.ts";
import { typeScriptApplicationContract } from "./schema.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptValueType,
} from "./schema.ts";
import { domain, fact } from "./semantic-schemas.ts";
import { mapTypeScriptValues, relationNoun } from "./value-mapping.ts";
import { renderValueTypes, union } from "./value-types.ts";
import { foldNonFiniteBrands, mapChildValues } from "./value-walk.ts";

const comment = Schema.optionalKey(Schema.NonEmptyString);
const writePolicy = {
  allowed: fact(Schema.Boolean),
  explicitNull: fact(Schema.Literals(["accepted", "generates-value", "rejected"])),
};
const hiddenColumnFields = {
  identity: Schema.Struct({ key: Schema.String, table: relationIdentitySchema }),
  name: Schema.String,
  readNullable: fact(Schema.Boolean),
  type: Schema.Struct({
    declared: fact(Schema.NullOr(domain)),
    enforcement: fact(Schema.Literals(["advisory", "enforced", "unconstrained"])),
    possibleValues: fact(Schema.Array(domain)),
  }),
};
const column = Schema.Struct({
  ...hiddenColumnFields,
  comment,
  computed: fact(
    Schema.NullOr(Schema.Struct({ storage: fact(Schema.Literals(["stored", "virtual"])) })),
  ),
  default: fact(Schema.Literals(["expression", "none", "null"])),
  identityGeneration: fact(Schema.Literals(["always", "by-default", "none"])),
  insert: Schema.Struct({
    ...writePolicy,
    omission: fact(Schema.Literals(["allowed", "required"])),
  }),
  update: Schema.Struct(writePolicy),
});
const columnKeys = Schema.Array(Schema.String);
const foreignKey = Schema.Struct({
  columns: columnKeys,
  name: Schema.optionalKey(Schema.String),
  target: Schema.Union([
    Schema.Struct({
      columns: columnKeys,
      status: Schema.Literal("resolved"),
      table: relationIdentitySchema,
    }),
    Schema.Struct({
      columnNames: Schema.optionalKey(columnKeys),
      name: Schema.String,
      status: Schema.Literal("unresolved"),
      table: relationIdentitySchema,
    }),
  ]),
});
const relation = {
  comment,
  identity: relationIdentitySchema,
  kind: Schema.Literals(["table", "view", "virtualTable"]),
  name: Schema.String,
};
const semanticSchema = Schema.Struct({
  dialect: Schema.String,
  relations: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...relation,
        columns: Schema.Array(column),
        foreignKeys: Schema.Array(foreignKey),
        hiddenColumns: Schema.optionalKey(Schema.Array(Schema.Struct(hiddenColumnFields))),
        keys: Schema.Array(
          Schema.Struct({ columns: columnKeys, kind: Schema.Literals(["primary", "unique"]) }),
        ),
        status: Schema.Literal("resolved"),
      }),
      Schema.Struct({
        ...relation,
        columnNames: Schema.optionalKey(columnKeys),
        status: Schema.Literals(["unresolved", "unsupported"]),
      }),
    ]),
  ),
});
const decodeInput = Schema.decodeUnknownEffect(semanticSchema);

const { factory } = ts;
/**
 * A brand identity as a reader names it: `public.accounts.id` for a column brand, the key for an
 * explicit one, after `<namespace>:` when there is one. Hovers show it instead of the encoded
 * identity, which only generated code needs to compare (ADR 0043, Decision 1).
 */
const readableBrandIdentity = (identity: string): string => {
  let parts: unknown;
  try {
    parts = JSON.parse(identity);
  } catch {
    return identity;
  }
  if (!Array.isArray(parts) || (parts[0] !== "column" && parts[0] !== "explicit")) {
    return identity;
  }
  const [, namespace, ...path] = parts as [string, string | null, ...(string | number | null)[]];
  const name = path.filter((part) => part !== null).join(".");
  return namespace === null ? name : `${namespace}:${name}`;
};

/** The value with every brand identity made readable, for a hover. */
const readableBrands = <Value extends TypeScriptValueType>(value: Value): Value => {
  const rewritten = mapChildValues(value, readableBrands);
  return rewritten.kind === "brand"
    ? { ...rewritten, identity: readableBrandIdentity(rewritten.identity) }
    : rewritten;
};

/** A declaration for a hover, which is not a module: no `export`. */
const hoverDeclaration = (declaration: ts.TypeAliasDeclaration) =>
  factory.updateTypeAliasDeclaration(
    declaration,
    undefined,
    declaration.name,
    declaration.typeParameters,
    declaration.type,
  );

const renderDescriptionValues = (
  schema: TypeScriptApplicationSchema,
  mapped: readonly TypeScriptValueType[],
) => {
  // Before the definitions are collected and brand identities are rewritten.
  const values = mapped.map(foldNonFiniteBrands(schema.namedTypes));
  const definitions = new Map(schema.namedTypes.map((definition) => [definition.id, definition]));
  const used = new Set<string>();
  const visit = (value: TypeScriptValueType): void => {
    switch (value.kind) {
      case "array":
        visit(value.element);
        break;
      case "brand":
        visit(value.base);
        break;
      case "limited":
        visit(value.value);
        break;
      case "named": {
        const definition = definitions.get(value.id);
        if (definition !== undefined && !used.has(value.id)) {
          used.add(value.id);
          visit(definition.value);
        }
        break;
      }
      case "object":
        value.properties.forEach((property) => visit(property.value));
        break;
      case "union":
        value.members.forEach(visit);
        break;
    }
  };
  values.forEach(visit);
  return Result.map(
    renderValueTypes(
      schema.namedTypes
        .filter(({ id }) => used.has(id))
        .map((named) => ({ ...named, value: readableBrands(named.value) })),
      values.map(readableBrands),
      schema.brand,
    ),
    (rendered) => ({
      // The Brand helper says nothing a reader needs; a configured type's import says where it comes from.
      definitions: [
        ...rendered.imports.map(printNode),
        ...rendered.namedTypes.map((declaration) => printNode(hoverDeclaration(declaration))),
      ],
      values: rendered.values,
    }),
  );
};

const describeColumn = (
  schema: TypeScriptApplicationSchema,
  { insert, notes, select, update }: TypeScriptColumn,
) =>
  Result.map(
    renderDescriptionValues(schema, [
      select,
      ...(insert.allowed ? [insert.value] : []),
      ...(update.allowed ? [update.value] : []),
    ]),
    (rendered) => {
      const [selectType, ...writes] = rendered.values;
      const never = factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword);
      let insertType = insert.allowed ? writes[0]! : never;
      if (insert.allowed && insert.omission === "allowed") {
        insertType = union([
          insertType,
          factory.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword),
        ]);
      }
      return {
        definitions: rendered.definitions,
        language: "typescript",
        ...(notes === undefined ? {} : { notes }),
        types: [
          { label: "select", text: printNode(selectType!) },
          { label: "insert", text: printNode(insertType) },
          { label: "update", text: printNode(update.allowed ? writes.at(-1)! : never) },
        ],
      };
    },
  );

export const mapper: MapperPlugin<
  SemanticDatabaseSchema,
  TypeScriptApplicationSchema,
  TypeScriptMapperOptions,
  CodegenError
> = {
  decodeInput: (value) =>
    decodeInput(value).pipe(
      Effect.mapError(
        (cause) =>
          new CodegenError({
            cause,
            code: "invalid-input",
            message: `Invalid TypeScript mapper input: ${cause.message}`,
          }),
      ),
    ),
  decodeOptions: decodeTypeScriptMapperOptions,
  describe: (schema, subject) => {
    const identity = "table" in subject ? subject.table : subject.column.table;
    const relation = schema.relations.find((candidate) =>
      Equal.equals(candidate.identity, identity),
    );
    if (relation === undefined) {
      return Result.succeed(undefined);
    }
    if ("column" in subject) {
      const column =
        relation.status === "mapped"
          ? relation.columns.find(({ identity }) => Equal.equals(identity, subject.column))
          : undefined;
      return column === undefined ? Result.succeed(undefined) : describeColumn(schema, column);
    }
    if (relation.status !== "mapped") {
      const messages = schema.diagnostics
        .filter(({ subjects }) =>
          subjects.some(
            (subject) =>
              subject.kind === "relation" && Equal.equals(subject.identity, relation.identity),
          ),
        )
        .map(({ message }) => message);
      return Result.succeed({
        language: "typescript",
        notes: messages.length > 0 ? messages : [`${relation.status} ${relationNoun(relation)}`],
        types: [],
      });
    }
    return Result.map(
      renderDescriptionValues(
        schema,
        relation.columns.map(({ select }) => select),
      ),
      (rendered) => {
        const row = factory.createTypeLiteralNode(
          relation.columns.map(({ propertyName }, index) =>
            factory.createPropertySignature(
              undefined,
              factory.createStringLiteral(propertyName),
              undefined,
              rendered.values[index]!,
            ),
          ),
        );
        return {
          definitions: rendered.definitions,
          language: "typescript",
          types: [{ label: "row", text: printNode(ts.setEmitFlags(row, ts.EmitFlags.SingleLine)) }],
        };
      },
    );
  },
  descriptor: { name: "typescript", output: typeScriptApplicationContract },
  map: (input, options) =>
    Effect.gen(function* () {
      const profile = yield* resolveTypeScriptProfile(input, options);
      const values = yield* mapTypeScriptValues(input, profile);
      const schema = yield* applyTypeScriptBrands(input, values, profile);
      return { diagnostics: schema.diagnostics, schema };
    }),
};
