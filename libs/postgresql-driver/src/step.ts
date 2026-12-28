// What may follow `COMMIT` (ADR 0030 Decision 4 and ADR 0075 Decision 14, planner decision Y1): a
// function of the statement's AST that gives the step's target, or why it may not run.
import type { Statement } from "@uncutsql/postgresql";

import { detachMode, finalizeReason } from "./body.ts";
import type { StepTarget } from "./progress.ts";

/** A step's target, or the refusal of the statement, with a reason where there is one. */
export type StepOutcome = { readonly reason: string | undefined } | { readonly target: StepTarget };

const refused = (reason?: string): StepOutcome => ({ reason });

/** A step names its relations in `public`, its `search_path`, unless it qualifies them. */
const named = (name: string, schema = "public") => ({ name, schema });

const createIndex = (statement: Extract<Statement, { _tag: "CreateIndex" }>): StepOutcome => {
  if (statement.concurrently !== true) {
    return refused("only CREATE INDEX CONCURRENTLY runs after COMMIT");
  }
  if (statement.ifNotExists) {
    return refused("IF NOT EXISTS hides an interrupted build: remove it");
  }
  if (statement.name === undefined) {
    return refused("name the index, so an interrupted build can be found");
  }
  const table = named(statement.table, statement.schema);
  return { target: { index: named(statement.name, table.schema), kind: "create", table } };
};

const dropIndex = (statement: Extract<Statement, { _tag: "DropIndex" }>): StepOutcome => {
  const [index, ...others] = statement.indexes;
  if (statement.concurrently !== true) {
    return refused("only DROP INDEX CONCURRENTLY runs after COMMIT");
  }
  if (statement.ifExists === true || statement.cascade === true) {
    return refused(`remove ${statement.ifExists === true ? "IF EXISTS" : "CASCADE"}`);
  }
  if (others.length > 0) {
    return refused("write one index per statement");
  }
  return index?.schema === undefined
    ? refused("qualify the index name")
    : { target: { index: named(index.name, index.schema), kind: "drop" } };
};

const alterTable = (statement: Extract<Statement, { _tag: "AlterTable" }>): StepOutcome => {
  // PostgreSQL takes a DETACH PARTITION alone.
  const [action] = statement.actions;
  if (action?._tag === "DetachPartition" && action.mode === "CONCURRENTLY") {
    return {
      target: {
        kind: "detach",
        parent: named(statement.table, statement.schema),
        partition: named(action.partition.name, action.partition.schema),
      },
    };
  }
  return refused(detachMode(statement) === "FINALIZE" ? finalizeReason : undefined);
};

/** The target of `statement` as a step, or why it may not follow `COMMIT`. */
export const stepOutcome = (statement: Statement): StepOutcome => {
  switch (statement._tag) {
    case "CreateIndex":
      return createIndex(statement);
    case "DropIndex":
      return dropIndex(statement);
    case "CommentOn": {
      const { target, text } = statement;
      return target.kind === "INDEX"
        ? {
            target: {
              comment: text ?? null,
              index: named(target.name, target.schema),
              kind: "comment",
            },
          }
        : refused();
    }
    case "Vacuum":
    case "Analyze":
      return { target: { kind: "vacuum" } };
    case "Cluster":
      return { target: { kind: "cluster", statement } };
    case "Reindex":
      return statement.concurrently === true && statement.kind === "SYSTEM"
        ? refused("cannot reindex system catalogs concurrently")
        : { target: { kind: "reindex", statement } };
    case "AlterTable":
      return alterTable(statement);
    default:
      return refused();
  }
};
