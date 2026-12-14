// Partitions in the driver (ADR 0056 Decision 5.11, PGT-08-9): the texts the catalog prints for a
// partition bound (`pg_get_expr(relpartbound, oid)`) and a partition key (`pg_get_partkeydef`),
// read into the shapes of the model's `postgresql:partitionOf` and `postgresql:partitionBy`.
import type { SchemaValue } from "@uncutsql/core";

/** The end of the quoted text that starts at `start`; a doubled quote is part of the text. */
const quotedEnd = (text: string, start: number): number => {
  const quote = text[start];
  let position = start + 1;
  while (position < text.length) {
    if (text[position] === quote) {
      if (text[position + 1] !== quote) {
        return position + 1;
      }
      position += 2;
    } else {
      position += 1;
    }
  }
  return text.length;
};

/** `text` split at the commas outside quotes and parentheses, each part trimmed. */
const splitList = (text: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  let position = 0;
  while (position < text.length) {
    const character = text[position]!;
    if (character === "'" || character === '"') {
      position = quotedEnd(text, position);
      continue;
    }
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
    } else if (character === "," && depth === 0) {
      parts.push(text.slice(from, position).trim());
      from = position + 1;
    }
    position += 1;
  }
  parts.push(text.slice(from).trim());
  return parts;
};

/** The inside of the parenthesized group that starts at `start`, and the position after it. */
const group = (
  text: string,
  start: number,
): { readonly end: number; readonly inner: string } | undefined => {
  if (text[start] !== "(") {
    return undefined;
  }
  let depth = 0;
  let position = start;
  while (position < text.length) {
    const character = text[position]!;
    if (character === "'" || character === '"') {
      position = quotedEnd(text, position);
      continue;
    }
    if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        return { end: position + 1, inner: text.slice(start + 1, position) };
      }
    }
    position += 1;
  }
  return undefined;
};

/**
 * The `bound` of `postgresql:partitionOf` for the text of `pg_get_expr(relpartbound, oid)`:
 * `DEFAULT`, `FOR VALUES IN (…)`, `FROM (…) TO (…)` or `WITH (modulus m, remainder r)`; each datum
 * is the text PostgreSQL prints. `undefined` for any other text.
 */
export const partitionBound = (definition: string): SchemaValue | undefined => {
  if (definition === "DEFAULT") {
    return "default";
  }
  const prefix = "FOR VALUES ";
  if (!definition.startsWith(prefix)) {
    return undefined;
  }
  const rest = definition.slice(prefix.length);
  if (rest.startsWith("IN ")) {
    const list = group(rest, 3);
    return list?.end === rest.length ? { in: splitList(list.inner) } : undefined;
  }
  if (rest.startsWith("FROM ")) {
    const from = group(rest, 5);
    const to =
      from === undefined || !rest.startsWith(" TO ", from.end)
        ? undefined
        : group(rest, from.end + 4);
    return from === undefined || to?.end !== rest.length
      ? undefined
      : { from: splitList(from.inner), to: splitList(to.inner) };
  }
  if (rest.startsWith("WITH ")) {
    const hash = group(rest, 5);
    const numbers = /^modulus (\d+), remainder (\d+)$/.exec(hash?.inner ?? "");
    return hash?.end === rest.length && numbers !== null
      ? { modulus: Number(numbers[1]), remainder: Number(numbers[2]) }
      : undefined;
  }
  return undefined;
};

/**
 * The strategy and the elements of `pg_get_partkeydef`, such as `RANGE (a, (b + 1), c COLLATE "C"
 * text_pattern_ops)`; `undefined` for any other text.
 */
export const partitionKeyText = (
  definition: string,
):
  | { readonly elements: readonly string[]; readonly strategy: "hash" | "list" | "range" }
  | undefined => {
  const strategy = /^(HASH|LIST|RANGE) /.exec(definition)?.[1]?.toLowerCase() as
    | "hash"
    | "list"
    | "range"
    | undefined;
  const elements = strategy === undefined ? undefined : group(definition, strategy.length + 1);
  return strategy === undefined || elements?.end !== definition.length
    ? undefined
    : { elements: splitList(elements.inner), strategy };
};

/**
 * What follows the column or the expression in a key element, as `pg_get_partkeydef` prints it:
 * a column is `columnSql`, an expression is parenthesized or a function call. `undefined` when
 * `element` does not start so.
 */
export const afterKeyExpression = (
  element: string,
  columnSql: string | null,
): string | undefined => {
  if (columnSql !== null) {
    return element.startsWith(columnSql) ? element.slice(columnSql.length) : undefined;
  }
  let open = 0;
  while (open < element.length && element[open] !== "(") {
    open = element[open] === '"' ? quotedEnd(element, open) : open + 1;
  }
  const inner = group(element, open);
  return inner === undefined ? undefined : element.slice(inner.end);
};
