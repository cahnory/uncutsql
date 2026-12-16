import { Data, Result } from "effect";

import type { DocumentDependencies } from "./dialect.ts";

/** One link of a cycle: `document` needs, at `statement`, what `declaredBy` declares. 0-based. */
export interface SchemaCycleStep {
  readonly declaredBy: number;
  readonly document: number;
  readonly label: string;
  readonly statement: number;
}

/** Schema documents need each other in a loop; no load order exists (ADR 0062 Decision 4.1). */
export class SchemaFileCycle extends Data.TaggedError("SchemaFileCycle")<{
  readonly steps: readonly SchemaCycleStep[];
}> {
  override get message(): string {
    return this.steps
      .map(
        (step) =>
          `document ${step.document + 1} statement ${step.statement + 1} needs ${step.label}, declared in document ${step.declaredBy + 1}`,
      )
      .join("\n");
  }
}

/** Binary min-heap of document indexes; the smallest index is the next one to load. */
class IndexHeap {
  private readonly items: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(value: number): void {
    const items = this.items;
    let at = items.length;
    items.push(value);
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (items[parent]! <= value) {
        break;
      }
      items[at] = items[parent]!;
      at = parent;
    }
    items[at] = value;
  }

  pop(): number {
    const items = this.items;
    const top = items[0]!;
    const last = items.pop()!;
    const length = items.length;
    if (length > 0) {
      let at = 0;
      for (;;) {
        let child = 2 * at + 1;
        if (child >= length) {
          break;
        }
        if (child + 1 < length && items[child + 1]! < items[child]!) {
          child += 1;
        }
        if (items[child]! >= last) {
          break;
        }
        items[at] = items[child]!;
        at = child;
      }
      items[at] = last;
    }
    return top;
  }
}

const keyOf = (key: { readonly key: string; readonly kind: string }): string =>
  `${key.kind}\0${key.key}`;

/**
 * The documents a need of `document` waits for: its declarers before it in path order, or every
 * declarer when none comes before it. So a directory that loads in path order keeps that order,
 * also when a name is declared again after a rename (ADR 0062 Decision 2.5).
 */
const sourcesOf = (list: readonly number[], document: number): readonly number[] => {
  const earlier = list.filter((declarer) => declarer < document);
  return earlier.length > 0 ? earlier : list.filter((declarer) => declarer !== document);
};

/**
 * Orders the documents of a schema directory so that each declares what it needs before a later
 * one uses it. Returns document indexes in load order: a stable topological sort with path order
 * as the tie-break, so path order is kept when it already satisfies every need. Without the hook,
 * or with fewer than two documents, the result is the identity. A cycle is refused with
 * `SchemaFileCycle`; there is no fallback to path order.
 */
export const orderSchemaDocuments = <Ast>(
  dialect: {
    readonly schemaDependencies?: (document: Ast) => DocumentDependencies;
  },
  documents: readonly Ast[],
): Result.Result<readonly number[], SchemaFileCycle> => {
  const count = documents.length;
  const identity = documents.map((_, index) => index);
  const hook = dialect.schemaDependencies;
  if (hook === undefined || count < 2) {
    return Result.succeed(identity);
  }

  const dependencies = documents.map((document) => hook(document));
  const declarers = new Map<string, number[]>();
  dependencies.forEach((item, index) => {
    for (const key of item.declares) {
      const id = keyOf(key);
      const list = declarers.get(id);
      if (list === undefined) {
        declarers.set(id, [index]);
      } else if (list[list.length - 1] !== index) {
        list.push(index);
      }
    }
  });

  const successors: number[][] = documents.map(() => []);
  const waiting = Array.from<number>({ length: count }).fill(0);
  dependencies.forEach((item, index) => {
    const seen = new Set<number>();
    for (const need of item.needs) {
      for (const declarer of sourcesOf(declarers.get(keyOf(need.key)) ?? [], index)) {
        if (seen.has(declarer)) {
          continue;
        }
        seen.add(declarer);
        successors[declarer]!.push(index);
        waiting[index]! += 1;
      }
    }
  });

  const ready = new IndexHeap();
  waiting.forEach((value, index) => {
    if (value === 0) {
      ready.push(index);
    }
  });
  const order: number[] = [];
  const done = Array.from<boolean>({ length: count }).fill(false);
  while (ready.size > 0) {
    const next = ready.pop();
    order.push(next);
    done[next] = true;
    for (const successor of successors[next]!) {
      waiting[successor]! -= 1;
      if (waiting[successor] === 0) {
        ready.push(successor);
      }
    }
  }
  if (order.length === count) {
    return Result.succeed(order);
  }

  return Result.fail(new SchemaFileCycle({ steps: cycleSteps(dependencies, declarers, done) }));
};

/** Walks first needs from the first document left until one repeats; returns the loop. */
const cycleSteps = (
  dependencies: readonly DocumentDependencies[],
  declarers: ReadonlyMap<string, readonly number[]>,
  done: readonly boolean[],
): readonly SchemaCycleStep[] => {
  const stepFrom = (document: number): SchemaCycleStep | undefined => {
    let best: SchemaCycleStep | undefined;
    for (const need of dependencies[document]!.needs) {
      if (best !== undefined && need.statement >= best.statement) {
        continue;
      }
      const declaredBy = sourcesOf(declarers.get(keyOf(need.key)) ?? [], document).find(
        (candidate) => !done[candidate],
      );
      if (declaredBy === undefined) {
        continue;
      }
      best = { declaredBy, document, label: need.label, statement: need.statement };
    }
    return best;
  };

  const path: SchemaCycleStep[] = [];
  const position = new Map<number, number>();
  let current = done.indexOf(false);
  for (;;) {
    const seenAt = position.get(current);
    if (seenAt !== undefined) {
      const loop = path.slice(seenAt);
      const first = loop.reduce(
        (best, step, index) => (step.document < loop[best]!.document ? index : best),
        0,
      );
      return [...loop.slice(first), ...loop.slice(0, first)];
    }
    const step = stepFrom(current);
    // A document left over always has a need on another document left over.
    if (step === undefined) {
      return path;
    }
    position.set(current, path.length);
    path.push(step);
    current = step.declaredBy;
  }
};
