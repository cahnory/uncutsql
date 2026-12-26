// The progress rule of ADR 0010 Decision 3 ("Resumption"): a pure comparison of the state recorded
// at `statements_done = c` with the live state, given the relations that statement `c + 1` names.
import type { Constraint, DatabaseSchema } from "@uncutsql/core";
import { compareCodePoints, stableJson } from "@uncutsql/core/utils";

import { defaultDatabase, fingerprintDifferences } from "./catalog.ts";
import type { CatalogFingerprint } from "./catalog.ts";
import type { ScriptStatement } from "./script.ts";
import { stepBoundary } from "./steps.ts";
import type { ExecutionStep } from "./steps.ts";

/** A canonical model and catalog fingerprint, as recorded in a progress row. */
export interface ProgressState {
  readonly fingerprint: CatalogFingerprint;
  readonly snapshot: DatabaseSchema;
}

/**
 * The objects one statement names. Relations are `<database>.<name>` with the connection's
 * database written `<default>`, as in a fingerprint entry; a database covers all its relations.
 */
export interface StatementTargets {
  readonly databases: readonly string[];
  readonly relations: readonly string[];
}

/**
 * - `equal`: statement `c + 1` had no effect; resume at `c + 1`.
 * - `statement`: only its targets differ; record `c + 1` with the live state, resume at `c + 2`.
 * - `differs`: refuse, listing `entries`.
 */
export type Resumption =
  | { readonly kind: "equal" }
  | { readonly kind: "statement" }
  | { readonly entries: readonly string[]; readonly kind: "differs" };

const owner = (identity: { readonly name: string; readonly schema?: string }): string =>
  `${identity.schema ?? defaultDatabase}.${identity.name}`;

/** Whether a relation (`db.name`), or an entry of it (`db.name.part`), is among `targets`. */
const covers = (targets: StatementTargets, name: string): boolean =>
  targets.relations.some((relation) => name === relation || name.startsWith(`${relation}.`)) ||
  targets.databases.some((database) => name.startsWith(`${database}.`));

const referencesTargets = (constraint: Constraint, targets: StatementTargets): boolean =>
  constraint.kind === "ForeignKey" &&
  covers(
    targets,
    `${String(constraint.properties["database"] ?? defaultDatabase)}.${String(constraint.properties["table"])}`,
  );

interface Difference {
  readonly covered: boolean;
  readonly entry: string;
}

/** The differing objects of one kind, keyed by owner. */
const compareObjects = <T>(
  kind: string,
  left: ReadonlyMap<string, T>,
  right: ReadonlyMap<string, T>,
  covered: (name: string, left: T | undefined, right: T | undefined) => boolean,
): Difference[] =>
  [...new Set([...left.keys(), ...right.keys()])].flatMap((name) => {
    const [before, after] = [left.get(name), right.get(name)];
    return stableJson(before) === stableJson(after)
      ? []
      : [{ covered: covered(name, before, after), entry: `${kind} ${name}` }];
  });

const byOwner = <
  T extends { readonly identity: { readonly name: string; readonly schema?: string } },
>(
  items: readonly T[] | undefined,
): Map<string, T> => new Map((items ?? []).map((item) => [owner(item.identity), item]));

/**
 * Compares the recorded state with the live one. `targets` are the relations of statement `c + 1`,
 * or undefined after the last statement (then only `equal` or `differs`). A table outside the
 * targets is covered when it differs only in foreign keys that reference them.
 */
export const resumption = (
  recorded: ProgressState,
  live: ProgressState,
  targets: StatementTargets | undefined,
): Resumption => {
  const inTargets = (name: string) => targets !== undefined && covers(targets, name);
  const differences = [
    ...compareObjects(
      "table",
      byOwner(recorded.snapshot.tables),
      byOwner(live.snapshot.tables),
      (name, before, after) => {
        if (inTargets(name)) {
          return true;
        }
        if (targets === undefined || before === undefined || after === undefined) {
          return false;
        }
        const strip = (table: typeof before) => ({
          ...table,
          constraints: table.constraints.filter(
            (constraint) => !referencesTargets(constraint, targets),
          ),
        });
        return stableJson(strip(before)) === stableJson(strip(after));
      },
    ),
    ...compareObjects(
      "view",
      byOwner(recorded.snapshot.views),
      byOwner(live.snapshot.views),
      (name) => inTargets(name),
    ),
    ...compareObjects(
      "database",
      new Map((recorded.snapshot.namespaces ?? []).map((item) => [item.name, item])),
      new Map((live.snapshot.namespaces ?? []).map((item) => [item.name, item])),
      (name) => targets !== undefined && targets.databases.includes(name),
    ),
    ...fingerprintDifferences(recorded.fingerprint, live.fingerprint).map((entry) => ({
      covered: inTargets(entry.slice(entry.indexOf(" ") + 1)),
      entry,
    })),
  ];
  if (differences.length === 0) {
    return { kind: "equal" };
  }
  const entries = differences.filter((difference) => !difference.covered);
  return entries.length === 0
    ? { kind: "statement" }
    : {
        entries: [...new Set(entries.map((difference) => difference.entry))].toSorted(
          compareCodePoints,
        ),
        kind: "differs",
      };
};

export type StepResumption =
  | { readonly decision: Resumption; readonly from: number; readonly kind: "resume" }
  | { readonly first: number; readonly kind: "interior"; readonly last: number }
  | { readonly kind: "invalid" };

/**
 * Step-aware resumption. Only a following legacy DDL singleton supplies statementTargets for
 * ADR0010 case 2. A following group gets exact recorded-state equality, never structural inference.
 */
export const stepResumption = (
  recorded: ProgressState,
  live: ProgressState,
  steps: readonly ExecutionStep[],
  done: number,
  targets: (statement: ScriptStatement) => StatementTargets,
): StepResumption => {
  const boundary = stepBoundary(steps, done);
  if (boundary.kind === "invalid") {
    return { kind: "invalid" };
  }
  if (boundary.kind === "interior") {
    return { first: boundary.step.first, kind: "interior", last: boundary.step.last };
  }
  const following = steps[boundary.nextIndex];
  const ddl = following?.kind === "ddl" ? following.statements[0]!.statement : undefined;
  const decision = resumption(recorded, live, ddl === undefined ? undefined : targets(ddl));
  return {
    decision,
    from: decision.kind === "statement" ? ddl!.number : done,
    kind: "resume",
  };
};

/** Refuses an offset inside a group instead of inferring a statement boundary from live structure. */
export const interiorMessage = (
  id: number,
  done: number,
  total: number,
  first: number,
  last: number,
  down = false,
): string =>
  `${down ? "The rollback of migration" : "Migration"} ${id} cannot resume at statement ${done} of ${total}: that offset is inside ${first === last ? `group statement ${first}` : `group statements ${first}–${last}`}; only recorded step boundaries are valid. Restore the progress marker, then run ${down ? "down" : "apply"} again.`;

/** Decision 3's refusal of case 3. */
export const differsMessage = (
  id: number,
  done: number,
  total: number,
  entries: readonly string[],
  down = false,
): string => {
  const subject = down ? `The rollback of migration ${id}` : `Migration ${id}`;
  const remedy = `Restore those objects, then run ${down ? "down" : "apply"} again.`;
  return done < total
    ? `${subject} stopped after statement ${done} of ${total}, and the database differs from the recorded state beyond statement ${done + 1}: ${entries.join(", ")}. ${remedy}`
    : `${subject} stopped after its last statement (${total} of ${total}), and the database differs from the recorded state: ${entries.join(", ")}. ${remedy}`;
};
