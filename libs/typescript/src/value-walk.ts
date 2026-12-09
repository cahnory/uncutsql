import { Equal } from "effect";

import type {
  TypeScriptNamedType,
  TypeScriptNonNullValueType,
  TypeScriptValueType,
} from "./schema.ts";

/**
 * The value with each direct child value replaced by `rewrite`'s result; an atom without children
 * is returned as is. A rewrite must keep each child valid where it sits.
 */
export const mapChildValues = <Value extends TypeScriptValueType>(
  value: Value,
  rewrite: (child: TypeScriptValueType) => TypeScriptValueType,
): Value => {
  const rebuild = (value: TypeScriptValueType): unknown => {
    switch (value.kind) {
      case "array":
        return { ...value, element: rewrite(value.element) };
      case "brand":
        return { ...value, base: rewrite(value.base) };
      case "limited":
        return { ...value, value: rewrite(value.value) };
      case "object":
        return {
          ...value,
          properties: value.properties.map((property) => ({
            ...property,
            value: rewrite(property.value),
          })),
        };
      case "union":
        return { ...value, members: value.members.map(rewrite) };
      default:
        return value;
    }
  };
  return rebuild(value) as Value;
};

/** The value with every `limited` atom replaced by the value it limits, at any depth. */
export const withoutLimits = <Value extends TypeScriptValueType>(value: Value): Value =>
  value.kind === "limited"
    ? (withoutLimits(value.value) as Value)
    : mapChildValues(value, withoutLimits);

/** The value with `nonFinite` removed from every number, at any depth. */
export const withoutNonFinite = <Value extends TypeScriptValueType>(value: Value): Value =>
  value.kind === "primitive" && value.name === "number"
    ? ({ kind: "primitive", name: "number" } as Value)
    : mapChildValues(value, withoutNonFinite);

/** Whether two brand bases have the same members, in any order. */
export const sameBase = (a: TypeScriptNonNullValueType, b: TypeScriptNonNullValueType) => {
  const left = a.kind === "union" ? a.members : [a];
  const right = b.kind === "union" ? b.members : [b];
  return (
    left.every((x) => right.some((y) => Equal.equals(x, y))) &&
    right.every((x) => left.some((y) => Equal.equals(x, y)))
  );
};

/**
 * A rewrite that replaces each inline brand differing from the named brand of its identity only by
 * `nonFinite` with a reference to that named type: TypeScript types cannot tell them apart.
 */
export const foldNonFiniteBrands = (namedTypes: readonly TypeScriptNamedType[]) => {
  const brands = new Map(
    namedTypes.flatMap(({ id, value }) =>
      value.kind === "brand" ? [[value.identity, { base: value.base, id }] as const] : [],
    ),
  );
  const fold = <Value extends TypeScriptValueType>(value: Value): Value => {
    const folded = mapChildValues(value, fold);
    if (folded.kind !== "brand") {
      return folded;
    }
    const named = brands.get(folded.identity);
    return named &&
      !sameBase(folded.base, named.base) &&
      sameBase(withoutNonFinite(folded.base), withoutNonFinite(named.base))
      ? ({ id: named.id, kind: "named" } as Value)
      : folded;
  };
  return fold;
};
