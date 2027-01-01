// The shape of a generated drop guard (ADR 0010 Decision 4), which lowering writes and the data
// flow lowering recognizes.
import type { CheckElement } from "../codecs/create-table/types.ts";

/** Reserved for the history tables and the guards. */
export const reservedPrefix = "__uncutsql_";

const guardPrefix = `${reservedPrefix}guard_`;

/** The name of the `n`th drop guard of a script. */
export const guardName = (n: number): string => `${guardPrefix}${n}`;

export const isGuardName = (name: string): boolean =>
  name.startsWith(guardPrefix) && /^\d+$/.test(name.slice(guardPrefix.length));

/** The check that fails on a row of the table, or on a non-NULL value of `column`. */
export const guardCheck = (name: string, column: string | undefined): CheckElement => ({
  _tag: "Check",
  constraint: name,
  expression:
    column === undefined
      ? { _tag: "BooleanLiteral", value: false }
      : {
          _tag: "IsExpression",
          expression: { _tag: "ColumnReference", column },
          negated: false,
          test: "NULL",
        },
});
