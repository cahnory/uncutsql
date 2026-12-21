import type { DatabaseTransform } from "@uncutsql/core";

import type { RoutineReference } from "../codecs/alter-function.ts";
import type { CreateTransform, DropTransform } from "../codecs/transform.ts";
import { typeSyntax } from "./functions.ts";
import { transformId } from "./routine-transforms.ts";
import type { TransformFunctionReference } from "./transforms.ts";
import { transformFunctions } from "./transforms.ts";

/** A transform function takes one `internal` argument, so the name, the schema and that find it. */
const reference = (function_: TransformFunctionReference): RoutineReference => ({
  arguments: [{ type: { name: "internal" } as never }],
  name: function_.name,
  schema: function_.schema,
});

/**
 * The `CREATE TRANSFORM` of each transform, by id (ADR 0073 Decisions 2.5 and 6.4), each element only
 * when the model holds it. A type that is not the model of this dialect is `{ error }`.
 */
export const transformStatements = (
  items: readonly DatabaseTransform[],
):
  | { readonly error: string }
  | {
      readonly byId: ReadonlyMap<string, CreateTransform>;
      readonly statements: readonly CreateTransform[];
    } => {
  const byId = new Map<string, CreateTransform>();
  for (const item of items) {
    const type = typeSyntax(item.type);
    if (type === undefined) {
      return { error: `Transform for language ${item.language} has a malformed type` };
    }
    const { fromSql, toSql } = transformFunctions(item);
    byId.set(transformId(item.type, item.language), {
      _tag: "CreateTransform",
      ...(fromSql === undefined ? {} : { fromSql: reference(fromSql) }),
      language: item.language,
      ...(toSql === undefined ? {} : { toSql: reference(toSql) }),
      type: type as never,
    });
  }
  return { byId, statements: [...byId.values()] };
};

/** `DROP TRANSFORM FOR type LANGUAGE lang`, never `CASCADE`. */
export const dropTransformStatement = (item: DatabaseTransform): DropTransform => ({
  _tag: "DropTransform",
  language: item.language,
  type: typeSyntax(item.type) as never,
});
