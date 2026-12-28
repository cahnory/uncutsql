import type { Expression } from "./types.ts";

/**
 * Whether `expression` is a `func_expr_windowless` of `gram.y`: a call that has no `OVER`, `FILTER`
 * or `WITHIN GROUP`. Plain calls, `CAST(…)`, the conditional functions, the SQL value functions
 * and the special-syntax calls are all of this kind.
 */
const windowless = (expression: Expression): boolean => {
  switch (expression._tag) {
    case "FunctionCall":
      return (
        expression.over === undefined &&
        expression.window === undefined &&
        expression.filter === undefined &&
        expression.withinGroup === undefined
      );
    case "JsonObjectAggCall":
    case "JsonArrayAggCall":
      return expression.over === undefined && expression.filter === undefined;
    case "CastExpression":
      return expression.syntax === "CAST";
    case "ConditionalExpression":
    case "SqlValueFunction":
    case "PositionCall":
    case "SubstringCall":
    case "TrimCall":
    case "OverlayCall":
    case "CollationFor":
    case "ExtractCall":
    case "NormalizeCall":
    case "TreatExpression":
    case "MergeActionCall":
    case "JsonObjectCall":
    case "JsonArrayCall":
    case "JsonArraySubquery":
    case "JsonParseCall":
    case "JsonScalarCall":
    case "JsonSerializeCall":
    case "JsonExistsCall":
    case "JsonValueCall":
    case "JsonQueryCall":
    case "XmlElementCall":
    case "XmlForestCall":
    case "XmlConcatCall":
    case "XmlPiCall":
    case "XmlRootCall":
    case "XmlParseCall":
    case "XmlSerializeCall":
    case "XmlExistsCall":
      return true;
    default:
      return false;
  }
};

/**
 * Whether `expression` is written without parentheses as an index or statistics term, the
 * `index_elem` and `stats_param` of `gram.y`: an unqualified column or a `func_expr_windowless`.
 */
export const bareTerm = (expression: Expression): boolean =>
  expression._tag === "ColumnReference"
    ? expression.table === undefined && expression.schema === undefined
    : windowless(expression);
