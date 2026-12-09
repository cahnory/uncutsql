import type { TypeScriptValueType } from "./schema.ts";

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
