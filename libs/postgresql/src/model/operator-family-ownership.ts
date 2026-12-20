import type { DatabaseAccessMethod, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { builtinAccessMethods } from "./builtin-catalog.ts";
import type { ModelFunctionMember, ModelOperatorMember } from "./operator-family-writing.ts";

/*
 * What a member that `CREATE OPERATOR CLASS` writes belongs to (ADR 0073 Decision 2.6), as PostgreSQL
 * 18.7 records it in `pg_depend` (checked natively, `tests/native/operator-classes.ts`). The engine
 * makes every member a hard dependency of the class, then calls the method's `amadjustmembers`:
 *
 * - btree: an operator or comparison function (1) with the class's type on both sides belongs to the
 *   class, every cross-type one and every other support function (sort support, `in_range`, equal
 *   image, options, skip support) to the family.
 * - hash: the same for the operator and function 1; the extended hash function and the options
 *   function belong to the family.
 * - gist: the operators belong to the family, and so do the optional support functions (compress,
 *   decompress, distance, fetch, options, sort support, translate); consistent (1), union (2),
 *   penalty (5), picksplit (6) and same (7) belong to the class, whatever their types.
 * - gin: the operators and every support function belong to the family but extract value (2) and
 *   extract query (3), which belong to the class.
 * - spgist: the operators and the optional functions (compress, options) belong to the family; 1 to 5
 *   belong to the class.
 * - brin has no `amadjustmembers`: every member, cross-type ones included, belongs to the class.
 *
 * A declared index method follows the built-in method of its handler. A method with another handler
 * is not known: its members belong to the class when they have its type on both sides.
 */

type Accessing = ReadonlyMap<string, DatabaseAccessMethod>;

/** The support functions a class owns, by method. */
const requiredFunctions: Readonly<Record<string, ReadonlySet<number>>> = {
  gin: new Set([2, 3]),
  gist: new Set([1, 2, 5, 6, 7]),
  spgist: new Set([1, 2, 3, 4, 5]),
};

/** The built-in method `method` is, or the one whose handler it uses. */
const likeMethod = (method: string, accessMethods: Accessing): string | undefined => {
  const builtin = builtinAccessMethods().find((item) => item.name === method);
  const handler = accessMethods.get(method)?.definition["postgresql:handler"];
  return (
    builtin?.name ??
    (isRecord(handler) && handler["schema"] === "pg_catalog"
      ? builtinAccessMethods().find(
          (item) => item.type === "index" && item.handler === handler["name"],
        )?.name
      : undefined)
  );
};

const same = (a: SchemaValue | undefined, b: SchemaValue | undefined): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Which members of a class of `type` belong to the class. */
export interface Ownership {
  readonly function: (member: ModelFunctionMember) => boolean;
  readonly operator: (member: ModelOperatorMember) => boolean;
}

export const ownershipOf = (
  method: string,
  type: SchemaValue | undefined,
  accessMethods: Accessing,
): Ownership => {
  const like = likeMethod(method, accessMethods);
  const sameType = (member: { readonly left?: SchemaValue; readonly right?: SchemaValue }) =>
    member.left !== undefined && same(member.left, type) && same(member.right, type);
  const required = like === undefined ? undefined : requiredFunctions[like];
  return {
    function: (member) => {
      if (required !== undefined) {
        return required.has(member.support);
      }
      if (like === "brin") {
        return true;
      }
      return like === "btree" || like === "hash"
        ? member.support === 1 && sameType(member)
        : sameType(member);
    },
    operator: (member) => {
      if (like === "gin" || like === "gist" || like === "spgist") {
        return false;
      }
      return like === "brin" || (member.orderFamily === undefined && sameType(member));
    },
  };
};
