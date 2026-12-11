// What parses and is not modelled yet (ADR 0053 Decision 3): replay refuses it, never ignores it.
import { NotModelledYet } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Refusal } from "./alterations.ts";

/** The `FROM` form of `node` itself that name resolution does not model yet. */
const fromForm = (node: Readonly<Record<string, unknown>>): string | undefined => {
  switch (node["_tag"]) {
    case "DerivedTable":
      return node["lateral"] === true ? "a LATERAL derived table" : "a derived table";
    case "FromList":
      return "a comma-separated FROM list";
    case "Join":
      return node["natural"] === true
        ? "NATURAL JOIN"
        : node["usingAlias"] !== undefined
          ? "an alias of USING"
          : node["alias"] !== undefined
            ? "an alias of a parenthesized join"
            : undefined;
    case "TableReference":
      return node["only"] === true
        ? "ONLY in FROM"
        : node["sample"] !== undefined
          ? "TABLESAMPLE"
          : node["columnAliases"] !== undefined
            ? "a column alias list"
            : undefined;
    default:
      return undefined;
  }
};

const firstForm = (node: unknown): string | undefined => {
  if (!Array.isArray(node) && !isRecord(node)) {
    return undefined;
  }
  const own = isRecord(node) ? fromForm(node) : undefined;
  if (own !== undefined) {
    return own;
  }
  for (const child of Object.values(node)) {
    const found = firstForm(child);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

/** Why `statement`, at any depth, uses a `FROM` form that is not modelled yet. */
export const unmodelledFrom = (statement: unknown): Refusal | undefined => {
  const form = firstForm(statement);
  return form === undefined
    ? undefined
    : { code: NotModelledYet, reason: `${form} is not modelled yet` };
};
