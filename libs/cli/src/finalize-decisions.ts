import { Effect } from "effect";

import { mergeStatementDecisions } from "@uncutsql/core";
import type { StatementDecisions } from "@uncutsql/core";

import type { DecisionWriterFlag } from "./config.ts";
import { readDecisions } from "./decision-file.ts";

type Entry = StatementDecisions["decisions"][number];

/**
 * One entry per line, in the order core sorts them. Entries are separated by a blank line: git
 * reports a merge conflict when both sides change adjacent lines, and two branches answering
 * neighbouring statements would otherwise conflict.
 */
const entryLine = ({ file, key, question, resolution }: Entry) =>
  `    ${JSON.stringify({ file, key, question, resolution: resolution ?? { action: "pending" } })}`;

/** `draft.decisions.json` (ADR 0045 Decision 5): `{ $schema, kind, version, decisions }`. */
export const finalizeDecisionFile = {
  /** A statement's question is identified by its file and key, like core matches answers. */
  identity: (entry: unknown) => {
    const { file, key } = (entry ?? {}) as { file?: unknown; key?: unknown };
    return typeof key === "string" && file !== undefined ? JSON.stringify([file, key]) : undefined;
  },
  kind: "finalize" as const,
  merge: (fresh: StatementDecisions, previous: unknown) =>
    Effect.sync(() => mergeStatementDecisions(fresh, previous)),
  schema: "finalize-decisions.schema.json",
  serialize: (document: object) => {
    const { $schema, decisions, kind, version } = document as { $schema: string } & {
      kind: string;
    } & StatementDecisions;
    const head = `{\n  "$schema": ${JSON.stringify($schema)},\n  "kind": ${JSON.stringify(kind)},\n  "version": ${version},\n  "decisions": [`;
    return decisions.length
      ? `${head}\n${decisions.map(entryLine).join(",\n\n")}\n  ]\n}\n`
      : `${head}]\n}\n`;
  },
  written: (document: StatementDecisions, path: string, flag: DecisionWriterFlag) => {
    const pending = document.decisions.filter((item) => item.resolution === undefined).length;
    return `Wrote ${path}: ${document.decisions.length} question(s), ${pending} pending. Set each resolution you accept to {"action": "accept"}, then rerun finalize without ${flag} (use --decisions with this path if it is not draft.decisions.json in the migrations directory).\n`;
  },
};

/**
 * Reads a finalize decision file; refuses another kind. Entries still pending are dropped: they
 * are unanswered, and core lists the question that stays open.
 */
export const readFinalizeDecisions = (selected: {
  decisions: string;
  decisionsRequired: boolean;
}) =>
  Effect.map(readDecisions(selected, "finalize"), (document) => {
    const list = (document as { decisions?: unknown } | undefined)?.decisions;
    return Array.isArray(list)
      ? {
          ...(document as object),
          decisions: list.filter(
            (entry) =>
              (entry as { resolution?: { action?: unknown } } | null)?.resolution?.action !==
              "pending",
          ),
        }
      : document;
  });
