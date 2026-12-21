import { tableKey } from "@uncutsql/core";
import type { DatabaseConversion, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { builtinConversions, encodingName } from "./builtin-catalog.ts";
import type { LanguageFunctionShape } from "./function-calls.ts";
import { ownerOption, relationIdentity } from "./identity.ts";

/*
 * Conversions (ADR 0073 Decisions 5.4 to 5.6). The definition holds the canonical encodings under
 * `postgresql:for` and `postgresql:to`, the function as a `{ name, schema }` reference under
 * `postgresql:function`, `postgresql:default` only when true (a default is absent, Decision 2.2) and
 * the owner under `postgresql:owner`. Names are unique per schema. The built-in conversions
 * (`builtinConversions()`) are all in `pg_catalog` and are not in the model.
 */

const forKey = "postgresql:for";
const toKey = "postgresql:to";
const functionKey = "postgresql:function";
const defaultKey = "postgresql:default";

/** The signature of a conversion function: `f(integer, integer, cstring, internal, integer, boolean)` returning `integer`. */
export const conversionFunctionShape: LanguageFunctionShape = {
  arguments: ["int4", "int4", "cstring", "internal", "int4", "bool"],
  display: ["integer", "integer", "cstring", "internal", "integer", "boolean"],
  result: "int4",
  resultMessage: (name) => `encoding conversion function ${name} must return type integer`,
};

/** A function a conversion names, as the model records it. */
export type ConversionFunctionReference = { readonly name: string; readonly schema: string };

/** The identity of the conversion a statement names; an unqualified name is in the default schema. */
const conversionIdentity = (written: {
  readonly name: string;
  readonly schema?: string;
}): TableIdentity => relationIdentity(written.schema, written.name);

/**
 * The canonical name of the encoding `written`, or the message of PostgreSQL's
 * `pg_char_to_encoding` failure for the `role` (`source` or `destination`).
 */
export const conversionEncoding = (
  written: string,
  role: "destination" | "source",
): { readonly name: string } | { readonly problem: string } => {
  const name = encodingName(written);
  return name === undefined
    ? { problem: `${role} encoding ${JSON.stringify(written)} does not exist` }
    : { name };
};

/** Where a conversion comes from. */
export type ConversionSource =
  | { readonly conversion: DatabaseConversion; readonly kind: "declared" }
  | { readonly kind: "builtin" };

/** What the replay holds that names conversions. */
export type ConversionScope = ReadonlyMap<string, DatabaseConversion>;

/**
 * Resolves the conversion a name reaches, as PostgreSQL's `get_conversion_oid` does: a qualified name
 * in its schema, an unqualified one in `pg_catalog` first (implicitly), then in the default schema of
 * the search path. `undefined` when no statement before declares it.
 */
export const conversionSource = (
  written: { readonly name: string; readonly schema?: string },
  conversions: ConversionScope,
): ConversionSource | undefined => {
  const builtin = (schema: string) =>
    builtinConversions().some((item) => item.namespace === schema && item.name === written.name);
  if (written.schema === undefined ? builtin("pg_catalog") : builtin(written.schema)) {
    return { kind: "builtin" };
  }
  const declared = conversions.get(tableKey(conversionIdentity(written)));
  return declared === undefined ? undefined : { conversion: declared, kind: "declared" };
};

/** The encodings and the default flag of a conversion, as the model records them. */
export interface ConversionDefinition {
  readonly default: boolean;
  readonly destination: string;
  readonly function: ConversionFunctionReference;
  readonly source: string;
}

/** The model of `CREATE [DEFAULT] CONVERSION`. */
export const conversionModel = (
  identity: TableIdentity,
  definition: ConversionDefinition,
): DatabaseConversion => ({
  definition: {
    [forKey]: definition.source,
    [toKey]: definition.destination,
    [functionKey]: definition.function,
    ...(definition.default ? { [defaultKey]: true } : {}),
  },
  identity,
  name: identity.name,
});

/** `conversion` owned by `role`; the words that denote the running role clear it. */
export const withConversionOwner = (
  conversion: DatabaseConversion,
  role: string | undefined,
): DatabaseConversion => {
  const { [ownerOption]: _owner, ...rest } = conversion.definition as Record<string, SchemaValue>;
  return {
    ...conversion,
    definition: role === undefined ? rest : { ...rest, [ownerOption]: role },
  };
};

/** The conversion moved or renamed to `identity`; its comment goes with it. */
export const movedConversion = (
  conversion: DatabaseConversion,
  identity: TableIdentity,
): DatabaseConversion => ({ ...conversion, identity, name: identity.name });

const isText = (value: unknown): value is string => typeof value === "string";

/** The function a conversion runs, as the model records it. */
export const conversionFunction = (
  conversion: DatabaseConversion,
): ConversionFunctionReference | undefined => {
  const value = conversion.definition[functionKey];
  return isRecord(value) && isText(value["name"]) && isText(value["schema"])
    ? { name: value["name"], schema: value["schema"] }
    : undefined;
};

/** Whether the conversion is a default one, and its encodings; `undefined` for a definition that is not ours. */
const conversionPair = (
  conversion: DatabaseConversion,
):
  | { readonly default: boolean; readonly destination: string; readonly source: string }
  | undefined => {
  const source = conversion.definition[forKey];
  const destination = conversion.definition[toKey];
  return isText(source) && isText(destination)
    ? { default: conversion.definition[defaultKey] === true, destination, source }
    : undefined;
};

/**
 * The default conversion of `schema` for the encodings, declared or, in `pg_catalog`, built in
 * (every built-in conversion is a default): `ConversionCreate` refuses a second one (Decision 5.6).
 */
export const hasDefaultConversion = (
  schema: string,
  source: string,
  destination: string,
  conversions: ConversionScope,
): boolean =>
  (schema === "pg_catalog" &&
    builtinConversions().some(
      (item) => item.default && item.from === source && item.to === destination,
    )) ||
  [...conversions.values()].some((item) => {
    const pair = conversionPair(item);
    return (
      item.identity.schema === schema &&
      pair !== undefined &&
      pair.default &&
      pair.source === source &&
      pair.destination === destination
    );
  });

/** The conversions in model order. */
export const orderConversions = (
  conversions: readonly DatabaseConversion[],
): readonly DatabaseConversion[] =>
  conversions.toSorted((left, right) =>
    compareCodePoints(tableKey(left.identity), tableKey(right.identity)),
  );

/**
 * The statements that write `items`, in model order (ADR 0073 Decision 2.5): `CREATE [DEFAULT]
 * CONVERSION`, then its owner when it has one; `byKey` holds each conversion's own, by `tableKey`.
 * A definition that is not the model of this dialect is `{ error }`.
 */
export const conversionStatements = (
  items: readonly DatabaseConversion[],
):
  | { readonly error: string }
  | {
      readonly byKey: ReadonlyMap<string, readonly Statement[]>;
      readonly statements: readonly Statement[];
    } => {
  const byKey = new Map<string, Statement[]>();
  for (const item of orderConversions(items)) {
    const { definition, identity } = item;
    const pair = conversionPair(item);
    const fn = conversionFunction(item);
    const owner = definition[ownerOption];
    if (
      pair === undefined ||
      fn === undefined ||
      identity.schema === undefined ||
      (definition[defaultKey] !== undefined && definition[defaultKey] !== true) ||
      (owner !== undefined && typeof owner !== "string")
    ) {
      return { error: `Conversion ${item.name} has a definition PostgreSQL does not represent` };
    }
    const target = { name: identity.name, schema: identity.schema };
    byKey.set(tableKey(identity), [
      {
        _tag: "CreateConversion",
        ...(pair.default ? { default: true as const } : {}),
        destination: pair.destination,
        function: { name: fn.name, schema: fn.schema },
        ...target,
        source: pair.source,
      },
      ...(typeof owner === "string"
        ? [{ _tag: "AlterConversionOwner" as const, ...target, role: owner }]
        : []),
    ]);
  }
  return { byKey, statements: [...byKey.values()].flat() };
};
