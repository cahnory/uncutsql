import type { Constraint, SchemaValue } from "@uncutsql/core";

/**
 * A syntax value as a schema value, `_tag` renamed `kind`. Syntax nodes hold JSON values only;
 * anything else (`undefined` in an array) is `null`, as JSON writes it.
 */
export const semanticValue = (value: unknown): SchemaValue => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(semanticValue);
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key === "_tag" ? "kind" : key, semanticValue(item)]),
    );
  }
  return null;
};
export const syntaxValue = (value: SchemaValue): unknown => {
  if (Array.isArray(value)) {
    return value.map(syntaxValue);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key === "kind" ? "_tag" : key,
        syntaxValue(item),
      ]),
    );
  }
  return value;
};

/** A model constraint as the syntax node that declares it. */
export const syntaxConstraint = (value: Constraint) => ({
  _tag: value.kind,
  ...Object.fromEntries(
    Object.entries(value.properties).map(([key, item]) => [key, syntaxValue(item)]),
  ),
});
