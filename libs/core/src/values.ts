// Dialect-independent value helpers, published through `@uncutsql/core/utils`.

/** Whether `value` is an object that is neither `null` nor an array: an AST node or model record. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The strings of `value` when it is an array, in order; anything else gives none. */
export const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/**
 * Orders strings by UTF-16 code units, as `<` and the default `sort` do: independent of the host
 * locale.
 */
export const compareCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Orders strings by Unicode code points. It differs from {@link compareCodeUnits} only when a
 * character beyond U+FFFF meets one in U+E000–U+FFFF.
 */
export const compareCodePoints = (left: string, right: string): number => {
  const a = Array.from(left, (character) => character.codePointAt(0)!);
  const b = Array.from(right, (character) => character.codePointAt(0)!);
  const index = a.findIndex((point, position) => point !== b[position]);
  return index < 0 ? a.length - b.length : b[index] === undefined ? 1 : a[index]! - b[index]!;
};

/** `value` with every regular expression metacharacter escaped. */
export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** JSON with sorted object keys and without undefined members, for structural equality and digests. */
export const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, member: unknown) =>
    isRecord(member)
      ? Object.fromEntries(
          Object.entries(member).toSorted(([left], [right]) => compareCodeUnits(left, right)),
        )
      : member,
  );
