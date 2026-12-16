// What PostgreSQL's grammar makes of the special-syntax forms (`gram.y`, `func_expr_common_subexpr`
// and the `AT`, `OVERLAPS` rules): a call of a `pg_catalog` function with the arguments in its
// order. The typing of an expression resolves the call in the catalog, as for any other call.
import type { Expression } from "../codecs/expression/types.ts";

/** A `pg_catalog` function call: the function's name and its arguments. */
export interface SpecialCall {
  readonly arguments: readonly Expression[];
  readonly name: string;
}

const trimFunctions = { BOTH: "btrim", LEADING: "ltrim", TRAILING: "rtrim" } as const;

/** The call a special-syntax node stands for, or `undefined` for any other node. */
export const specialCall = (expression: Expression): SpecialCall | undefined => {
  switch (expression._tag) {
    case "PositionCall": {
      return { arguments: [expression.string, expression.substring], name: "position" };
    }
    case "SubstringCall": {
      const { escape, for: count, from, pattern, string } = expression;
      if (pattern !== undefined && escape !== undefined) {
        return { arguments: [string, pattern, escape], name: "substring" };
      }
      // `FOR` alone starts at 1.
      return {
        arguments: [
          string,
          from ?? { _tag: "NumericLiteral", value: "1" },
          ...(count === undefined ? [] : [count]),
        ],
        name: "substring",
      };
    }
    case "TrimCall": {
      return {
        arguments: [
          ...expression.arguments,
          ...(expression.characters === undefined ? [] : [expression.characters]),
        ],
        name: trimFunctions[expression.side ?? "BOTH"],
      };
    }
    case "OverlayCall": {
      const { for: count, from, placing, string } = expression;
      return {
        arguments: [string, placing, from, ...(count === undefined ? [] : [count])],
        name: "overlay",
      };
    }
    case "CollationFor": {
      return { arguments: [expression.expression], name: "pg_collation_for" };
    }
    case "ExtractCall": {
      return {
        arguments: [{ _tag: "StringLiteral", value: expression.field }, expression.source],
        name: "extract",
      };
    }
    case "AtTimeZone": {
      return { arguments: [expression.zone, expression.expression], name: "timezone" };
    }
    case "AtLocal": {
      return { arguments: [expression.expression], name: "timezone" };
    }
    case "XmlExistsCall": {
      return { arguments: [expression.path, expression.passing], name: "xmlexists" };
    }
    case "OverlapsExpression": {
      return {
        arguments: [...expression.left.elements, ...expression.right.elements],
        name: "overlaps",
      };
    }
    default: {
      return undefined;
    }
  }
};
