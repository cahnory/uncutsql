import type { DatabaseAccessMethod } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { CreateAccessMethod } from "../codecs/access-method.ts";

const handlerKey = "postgresql:handler";

/**
 * The `CREATE ACCESS METHOD` statements of `items`, by name (ADR 0073 Decision 2.5): each is written
 * after its handler function. A definition that is not the model of this dialect is `{ error }`.
 */
export const accessMethodStatements = (
  items: readonly DatabaseAccessMethod[],
):
  | { readonly error: string }
  | {
      readonly byName: ReadonlyMap<string, CreateAccessMethod>;
      readonly statements: readonly CreateAccessMethod[];
    } => {
  const byName = new Map<string, CreateAccessMethod>();
  for (const item of items.toSorted((left, right) => compareCodePoints(left.name, right.name))) {
    const handler = item.definition[handlerKey];
    if (
      (item.kind !== "index" && item.kind !== "table") ||
      !isRecord(handler) ||
      typeof handler["name"] !== "string" ||
      typeof handler["schema"] !== "string"
    ) {
      return { error: `Access method ${item.name} has a definition PostgreSQL does not represent` };
    }
    byName.set(item.name, {
      _tag: "CreateAccessMethod",
      handler: { name: handler["name"], schema: handler["schema"] },
      kind: item.kind,
      name: item.name,
    });
  }
  return { byName, statements: [...byName.values()] };
};
