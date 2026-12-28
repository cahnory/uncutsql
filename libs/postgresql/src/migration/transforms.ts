// Transforms in a migration (ADR 0073 Decisions 2.5, 6.4 and 6.9). A transform is identified by its
// type and language: a changed `FROM SQL` or `TO SQL` function is `CREATE OR REPLACE TRANSFORM`, and
// any other difference is a drop and a create (the diff reports it as both). A transform is written
// after its type, language and functions and before the routines whose clause names it, and dropped
// after those routines and before its functions.

import { schemaValueEqual } from "@uncutsql/core";
import type { DatabaseSchema, DatabaseTransform, MigrationProcedure } from "@uncutsql/core";

import { transformId } from "../model/routine-transforms.ts";
import { dropTransformStatement, transformStatements } from "../model/transform-statements.ts";
import { transformFunctions } from "../model/transforms.ts";
import type { MigrationOperation } from "./plan.ts";

/** What a migration does to the transforms. */
export interface TransformOperations {
  /** Transforms the before model has and the after model lacks, in the reverse of the creation order. */
  readonly drops: ReadonlyMap<
    string,
    { readonly operation: MigrationOperation; readonly transform: DatabaseTransform }
  >;
  /** Before transforms that stay and are replaced: they keep their functions until the replace. */
  readonly replaced: ReadonlySet<string>;
  /** Transforms the after model adds or changes, in model order, with the operation that writes each. */
  readonly writes: ReadonlyMap<
    string,
    { readonly operation: MigrationOperation; readonly transform: DatabaseTransform }
  >;
}

export const transformOperations = ({
  after,
  procedures,
}: {
  readonly after: DatabaseSchema;
  readonly procedures: readonly MigrationProcedure[];
}): TransformOperations => {
  const written = transformStatements(after.transforms ?? []);
  const byId = "error" in written ? new Map() : written.byId;
  const writes = new Map<string, { operation: MigrationOperation; transform: DatabaseTransform }>();
  const drops: [string, { operation: MigrationOperation; transform: DatabaseTransform }][] = [];
  const replaced = new Set<string>();
  for (const procedure of procedures) {
    if (procedure._tag === "CreateTransform") {
      const { transform } = procedure;
      const id = transformId(transform.type, transform.language);
      writes.set(id, {
        operation: { _tag: "CreateTransform", definition: byId.get(id)! },
        transform,
      });
    } else if (procedure._tag === "AlterTransform") {
      const { after: next, before } = procedure;
      const id = transformId(next.type, next.language);
      const sameFunctions = schemaValueEqual(
        transformFunctions(before) as never,
        transformFunctions(next) as never,
      );
      if (!sameFunctions) {
        replaced.add(id);
        writes.set(id, {
          operation: { _tag: "CreateTransform", definition: { ...byId.get(id)!, orReplace: true } },
          transform: next,
        });
      }
    } else if (procedure._tag === "DropTransform") {
      const { transform } = procedure;
      drops.push([
        transformId(transform.type, transform.language),
        {
          operation: { _tag: "DropTransform", statement: dropTransformStatement(transform) },
          transform,
        },
      ]);
    }
  }
  return { drops: new Map(drops.toReversed()), replaced, writes };
};
