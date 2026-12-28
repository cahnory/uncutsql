// Operators in a migration (ADR 0073 Decisions 2.5, 3.1 and 3.2). An operator is created after the
// functions and types it names and dropped before them, after the objects that use it. PostgreSQL 18
// changes in place (`AlterOperator`): the restriction and join estimators (set, changed, or `NONE`),
// `COMMUTATOR` and `NEGATOR` from unset to set, `HASHES` and `MERGES` from unset to set, and the owner.
// A shell becomes a full operator with `CREATE OPERATOR`. Any other change is a drop and a create.
// A link is held on both operators and `DROP OPERATOR` clears the ones that point to the operator,
// so the changes are compared with what the drops leave and the creates link back.

import { operatorKey } from "@uncutsql/core";
import type { DatabaseOperator } from "@uncutsql/core";

import type { QualifiedName } from "../codecs/create-table/clauses.ts";
import type { OperatorName, OperatorSignature } from "../codecs/operator.ts";
import type { Statement } from "../codecs/schema.ts";
import { typeSyntax } from "../model/functions.ts";
import { ownerOption } from "../model/identity.ts";
import {
  commutatorKey,
  hashesKey,
  isShellOperator,
  joinKey,
  mergesKey,
  negatorKey,
  operatorDescription,
  operatorFunctionKey,
  operatorLinks,
  operatorOperands,
  operatorReference,
  operatorStatements,
  orderOperators,
  restrictKey,
} from "../model/operators.ts";
import type { OperatorReference } from "../model/operators.ts";
import type { MigrationOperation } from "./plan.ts";

const ownerOf = (operator: DatabaseOperator): string | undefined => {
  const owner = operator.definition[ownerOption];
  return typeof owner === "string" ? owner : undefined;
};

const sameReference = (
  left: OperatorReference | undefined,
  right: OperatorReference | undefined,
) =>
  left === undefined || right === undefined
    ? left === right
    : left.name === right.name && left.schema === right.schema;

/** The attributes `ALTER OPERATOR … SET` changes. */
interface InPlace {
  commutator?: OperatorName;
  hashes?: true;
  join?: QualifiedName | null;
  merges?: true;
  negator?: OperatorName;
  restrict?: QualifiedName | null;
}

const signature = (operator: DatabaseOperator): OperatorSignature => {
  const left = operator.left === undefined ? undefined : typeSyntax(operator.left);
  return {
    ...(left === undefined ? {} : { left: { type: left as never } }),
    name: operator.identity.name,
    right: { type: typeSyntax(operator.right) as never },
    schema: operator.identity.schema!,
  };
};

/** `schema.name(left, right)` for messages, `NONE` for the missing left type. */
export const operatorName = (operator: DatabaseOperator): string =>
  `${operator.identity.schema}.${operatorDescription(operator.identity.name, operatorOperands(operator))}`;

/** What a migration does to the operators. */
export interface OperatorOperations {
  /** The keys of the operators the migration creates (added, recreated, or a shell completed). */
  readonly created: ReadonlySet<string>;
  /** The operators the after model adds or changes, created in model order, then the in-place changes. */
  readonly creates: readonly MigrationOperation[];
  /** The operators the before model removes or changes, dropped before their functions and types. */
  readonly drops: readonly MigrationOperation[];
  /** The keys of the operators dropped, removed or recreated. */
  readonly gone: ReadonlySet<string>;
  /** The full operators of the after model that this migration neither drops nor creates. */
  readonly kept: readonly DatabaseOperator[];
  /** Shells of the after model that no written `CREATE OPERATOR` creates. */
  readonly standaloneShells: readonly DatabaseOperator[];
}

/** The operations of the operators of `before` and `after`. */
export const operatorOperations = ({
  after,
  before,
}: {
  readonly after: readonly DatabaseOperator[];
  readonly before: readonly DatabaseOperator[];
}): OperatorOperations => {
  const beforeMap = new Map(before.map((item) => [operatorKey(item), item]));
  const afterMap = new Map(after.map((item) => [operatorKey(item), item]));
  const written = operatorStatements(after);
  const statements: ReadonlyMap<string, readonly Statement[]> =
    "error" in written ? new Map() : written.byKey;
  const removed = [...beforeMap.keys()].filter((key) => !afterMap.has(key));
  const linkOf = (operator: DatabaseOperator, link: string) =>
    operatorLinks(operator).find((item) => item.key === link)?.target;

  let recreate = new Set<string>();
  let alters = new Map<string, InPlace>();
  for (;;) {
    const gone = new Set([...removed, ...recreate]);
    const next = new Set(recreate);
    const settled = new Set(
      [...afterMap.keys()].filter((key) => {
        const old = beforeMap.get(key);
        return old === undefined || isShellOperator(old) || recreate.has(key);
      }),
    );
    const implied = new Set<string>();
    alters = new Map();
    for (const [key, now] of afterMap) {
      const old = beforeMap.get(key);
      if (old === undefined || recreate.has(key)) {
        continue;
      }
      if (isShellOperator(old)) {
        continue;
      }
      if (isShellOperator(now)) {
        next.add(key);
        continue;
      }
      const set: InPlace = {};
      let rebuild = !sameReference(
        operatorReference(old, operatorFunctionKey),
        operatorReference(now, operatorFunctionKey),
      );
      for (const link of [commutatorKey, negatorKey]) {
        const target = linkOf(old, link);
        const was =
          target !== undefined && gone.has(target) ? undefined : operatorReference(old, link);
        const wanted = operatorReference(now, link);
        if (sameReference(was, wanted)) {
          continue;
        }
        const other = linkOf(now, link);
        if (was !== undefined || wanted === undefined || other === undefined) {
          rebuild = true;
        } else if (implied.has(`${key}\n${link}`)) {
          continue;
        } else if (
          settled.has(other) &&
          afterMap.get(other) !== undefined &&
          linkOf(afterMap.get(other)!, link) === key &&
          !isShellOperator(afterMap.get(other)!)
        ) {
          // The `CREATE OPERATOR` of the other operator links back to this one.
          continue;
        } else if (
          beforeMap.get(other) === undefined ||
          isShellOperator(beforeMap.get(other)!) ||
          afterMap.get(other) === undefined ||
          isShellOperator(afterMap.get(other)!) ||
          gone.has(other)
        ) {
          rebuild = true;
        } else {
          if (link === commutatorKey) {
            set.commutator = { name: wanted.name, schema: wanted.schema };
          } else {
            set.negator = { name: wanted.name, schema: wanted.schema };
          }
          implied.add(`${other}\n${link}`);
        }
      }
      for (const [flag, name] of [
        [hashesKey, "hashes"],
        [mergesKey, "merges"],
      ] as const) {
        if (old.definition[flag] === true && now.definition[flag] !== true) {
          rebuild = true;
        } else if (old.definition[flag] !== true && now.definition[flag] === true) {
          set[name] = true;
        }
      }
      for (const [estimator, name] of [
        [restrictKey, "restrict"],
        [joinKey, "join"],
      ] as const) {
        const was = operatorReference(old, estimator);
        const wanted = operatorReference(now, estimator);
        if (!sameReference(was, wanted)) {
          set[name] = wanted === undefined ? null : { name: wanted.name, schema: wanted.schema };
        }
      }
      if (rebuild) {
        next.add(key);
      } else if (Object.keys(set).length) {
        alters.set(key, set);
      }
    }
    if (next.size === recreate.size) {
      break;
    }
    recreate = next;
  }

  const gone = new Set([...removed, ...recreate]);
  const created = new Set<string>();
  for (const [key, now] of afterMap) {
    const old = beforeMap.get(key);
    if (isShellOperator(now)) {
      continue;
    }
    if (old === undefined || isShellOperator(old) || recreate.has(key)) {
      created.add(key);
    }
  }
  const standaloneShells = [...afterMap]
    .filter(([key, now]) => {
      const old = beforeMap.get(key);
      if (!isShellOperator(now) || (old !== undefined && isShellOperator(old) && !gone.has(key))) {
        return false;
      }
      return ![...created].some((made) =>
        operatorLinks(afterMap.get(made)!).some((link) => link.target === key),
      );
    })
    .map(([, now]) => now);

  const drops = orderOperators(before.filter((item) => gone.has(operatorKey(item)))).map(
    (item): MigrationOperation => ({ _tag: "DropOperator", operator: signature(item) }),
  );
  const creates: MigrationOperation[] = orderOperators(
    after.filter((item) => created.has(operatorKey(item))),
  ).flatMap((item) =>
    (statements.get(operatorKey(item)) ?? []).map((statement): MigrationOperation =>
      statement._tag === "CreateOperator"
        ? { _tag: "CreateOperator", definition: statement }
        : { _tag: "AlterOperator", statement: statement as never },
    ),
  );
  for (const item of orderOperators(after)) {
    const key = operatorKey(item);
    const old = beforeMap.get(key);
    if (created.has(key) || old === undefined || isShellOperator(item)) {
      continue;
    }
    const set = alters.get(key);
    if (set !== undefined) {
      creates.push({
        _tag: "AlterOperator",
        statement: { _tag: "AlterOperatorSet", ...signature(item), ...set },
      });
    }
    if (ownerOf(old) !== ownerOf(item)) {
      creates.push({
        _tag: "AlterOperator",
        statement: {
          _tag: "AlterOperatorOwner",
          ...signature(item),
          role: ownerOf(item) ?? "CURRENT_USER",
        },
      });
    }
  }
  return {
    created,
    creates,
    drops,
    gone,
    kept: after.filter(
      (item) =>
        !isShellOperator(item) && !gone.has(operatorKey(item)) && !created.has(operatorKey(item)),
    ),
    standaloneShells,
  };
};
