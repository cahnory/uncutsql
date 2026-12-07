// Dialect-independent value helpers, published through `@uncutsql/core/utils`.

/** Whether `value` is an object that is neither `null` nor an array: an AST node or model record. */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The outermost nodes tagged `tag` inside `value`, in order. */
export const taggedNodes = (
  value: unknown,
  tag: string,
): readonly Readonly<Record<string, unknown>>[] => {
  if (Array.isArray(value)) {
    return value.flatMap((item) => taggedNodes(item, tag));
  }
  if (!isRecord(value)) {
    return [];
  }
  return value["_tag"] === tag
    ? [value]
    : Object.values(value).flatMap((item) => taggedNodes(item, tag));
};

/** `items` deduplicated by `key` and ordered by it. */
export const uniqueSorted = <A>(items: readonly A[], key: (item: A) => string): readonly A[] =>
  [...new Map(items.map((item) => [key(item), item]))]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, item]) => item);

/** The strings of `value` when it is an array, in order; anything else gives none. */
export const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** A UTF-16 code unit mapped so that surrogates, which encode code points past U+FFFF, sort last. */
const codePointRank = (unit: number): number =>
  unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit;

/**
 * Orders strings by Unicode code points, as UTF-8 bytes sort: independent of the host locale. The
 * one order of the project's sorted output.
 */
export const compareCodePoints = (left: string, right: string): number => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a !== b) {
      return codePointRank(a) - codePointRank(b);
    }
  }
  return left.length - right.length;
};

/** `value` with every regular expression metacharacter escaped. */
export const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** JSON with sorted object keys and without undefined members, for structural equality and digests. */
export const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, member: unknown) =>
    isRecord(member)
      ? Object.fromEntries(
          Object.entries(member).toSorted(([left], [right]) => compareCodePoints(left, right)),
        )
      : member,
  );

/** `text` with ASCII letters folded to lower case and every other character unchanged. */
export const lowercaseAscii = (text: string): string =>
  text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** `text` with ASCII letters folded to upper case and every other character unchanged. */
export const uppercaseAscii = (text: string): string =>
  text.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
