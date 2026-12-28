/**
 * The fit guard hook (ADR 0049 Decision 2, option (b)). SQLite either alters a value outside a
 * column's domain without a trace, or keeps or refuses it, so no answer is a `Guard`. The table of
 * reasons is in `DEVELOPMENT.md`.
 */
import type { DatabaseTable, Dialect, FitGuardRequest, SemanticValueDomain } from "@uncutsql/core";

import { nonNumericClass } from "./semantic-column-type.ts";
import { resolveTableColumns } from "./semantic-columns.ts";
import { deriveTableKeys } from "./semantic-keys.ts";
import { affinity, strict } from "./type-change.ts";
import type { Affinity } from "./type-change.ts";

/** The table option under which the flow states the `OR` verb of an `INSERT` or `UPDATE`. */
export const statementVerbOption = "sqlite:statement OR";

/** The table option under which the flow states that the table is in an attached schema. */
export const attachedOption = "sqlite:attached";

/** The table option under which the flow states that the table is an R*Tree. */
export const rtreeOption = "sqlite:rtree";

/** The integers a REAL holds exactly: those from -2^53 to 2^53. */
const exactReal = 2n ** 53n;
const exactAsReal = (domain: SemanticValueDomain) =>
  domain.kind === "integer" &&
  domain.minimum !== undefined &&
  domain.maximum !== undefined &&
  BigInt(domain.minimum) >= -exactReal &&
  BigInt(domain.maximum) <= exactReal;

const numericText = (domain: SemanticValueDomain) =>
  domain.kind === "text" && !("class" in domain && domain.class === nonNumericClass);

/**
 * How a column of `target` affinity may silently alter a value of `domain`; `undefined` when it keeps
 * or refuses every one. `STRICT` only turns what the affinity leaves alone into an error.
 */
const alteration = (
  target: Affinity,
  strictTable: boolean,
  domain: SemanticValueDomain,
): string | undefined => {
  switch (target) {
    case "integer":
    case "numeric": {
      if (!numericText(domain)) {
        return undefined;
      }
      return strictTable
        ? "a STRICT INTEGER column stores text that spells a whole number as that number ('12' as 12)"
        : "numeric affinity stores text that spells a number as that number ('0012' as 12, '1e2' as 100)";
    }
    case "real": {
      if (numericText(domain)) {
        return "REAL affinity stores text that spells a number as that number ('0012' as 12.0)";
      }
      return domain.kind === "integer" && !exactAsReal(domain)
        ? "REAL affinity rounds integers beyond 2^53"
        : undefined;
    }
    case "text": {
      return domain.kind === "integer" || domain.kind === "real"
        ? "TEXT affinity stores a number as its text"
        : undefined;
    }
    default: {
      return undefined;
    }
  }
};

/** What any value at all may undergo: every alteration of the affinity. */
const everyValue: readonly SemanticValueDomain[] = [
  { kind: "integer" },
  { kind: "real" },
  { kind: "text" },
  { kind: "binary" },
];

/** How a `NOT NULL` column silently takes a NULL; `undefined` when the statement fails. */
const nullAlteration = (model: DatabaseTable, column: string): string | undefined => {
  const keys = deriveTableKeys(model).keys.map(({ key }) => key);
  const resolved = resolveTableColumns(model, keys).find(
    ({ identity }) => identity.key === column,
  )!;
  // A NULL rowid is a datatype mismatch, whatever its constraints say.
  if (
    resolved.identityGeneration.status === "known" &&
    resolved.identityGeneration.value !== "none"
  ) {
    return undefined;
  }
  const { constraints } = model.columns.find((item) => item.key === column)!;
  const declared = constraints.findLast(({ kind }) => kind === "NotNull")?.properties.onConflict;
  // The statement's verb overrides the constraint's.
  const verb = model.options[statementVerbOption] ?? declared;
  if (verb === "IGNORE") {
    return "ON CONFLICT IGNORE skips the row that holds the NULL";
  }
  // Without a default to store, REPLACE fails.
  const defaulted = resolved.default.status !== "known" || resolved.default.value === "expression";
  return verb === "REPLACE" && defaulted
    ? "ON CONFLICT REPLACE stores the default instead of NULL"
    : undefined;
};

export const fitGuard: NonNullable<Dialect<unknown, unknown>["fitGuard"]> = ({
  column,
  model,
  source,
  target,
}: FitGuardRequest) => {
  // No migration runs on an attached schema, so no fit question is asked about one.
  if (model?.options[attachedOption]) {
    return { _tag: "NoGuardNeeded" };
  }
  const definition = model?.columns.find((item) => item.key === column);
  if (!model || !definition) {
    return { _tag: "NoGuardPossible", coercion: "the column's declaration is not known" };
  }
  // Only its `id` and coordinates refuse a value, and SQLite converts whatever they cannot hold.
  if (model.options[rtreeOption]) {
    return {
      _tag: "NoGuardPossible",
      coercion:
        "an R*Tree converts what its id and coordinates cannot hold exactly, NULL, text and a CAST result included (rtree: 32-bit floats; rtree_i32: 32-bit integers)",
    };
  }
  const side = { column: definition, table: model };
  const into = affinity(side);
  const coercions = new Set(
    (source.values === "anything" ? everyValue : source.values).map((domain) =>
      alteration(into, strict(side), domain),
    ),
  );
  if (source.null !== "never" && !target.nullable) {
    coercions.add(nullAlteration(model, column));
  }
  coercions.delete(undefined);
  return coercions.size > 0
    ? { _tag: "NoGuardPossible", coercion: [...coercions].join("; ") }
    : { _tag: "NoGuardNeeded" };
};
