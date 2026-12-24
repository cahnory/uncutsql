// Security labels (ADR 0073 Decision 13): the object a `SECURITY LABEL` names, the folding of the
// labels of a replay into `securityLabels`, and the statements that write a model's labels back.
// A label is held in the replay's `comments` map (`label-slots.ts`), so it follows its object.
import { functionKey, OpaqueStatement, securityLabelKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseSecurityLabel,
  CommentTarget as ModelTarget,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type { CommentTarget } from "../codecs/comment.ts";
import type { SecurityLabel } from "../codecs/security-label.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { functionTarget, resolveComment, slotOf } from "./comments.ts";
import type { CommentResolution, CommentState } from "./comments.ts";
import { isForeignTable } from "./foreign-tables.ts";
import { typeSyntax } from "./functions.ts";
import { relationIdentity } from "./identity.ts";
import { providedSlot, readLabelSlot } from "./label-slots.ts";
import { largeObjectRefusal } from "./large-objects.ts";
import { slotTargets } from "./slot-targets.ts";
import { isMaterialized } from "./views.ts";

/**
 * The object a `SECURITY LABEL` names: the slot of its object. A target resolves as a `COMMENT ON`
 * target does, with its codes and with messages that start `SECURITY LABEL ON`, except that an
 * object a declared extension provides is accepted (Decision 13.5), and that a domain may be written
 * `ON TYPE`.
 */
export const resolveSecurityLabel = (
  target: CommentTarget,
  state: CommentState,
): CommentResolution => {
  if (target.kind === "LARGE OBJECT") {
    return {
      code: OpaqueStatement,
      label: target.oid,
      message: `SECURITY LABEL ON LARGE OBJECT ${target.oid}: ${largeObjectRefusal}`,
    };
  }
  if (target.kind === "TYPE") {
    const key = tableKey(relationIdentity(target.schema, target.name));
    if (state.domains.has(key)) {
      return { label: target.name, slot: slotOf("domain", key) };
    }
  }
  const resolution = resolveComment(target, state);
  if (!("code" in resolution)) {
    return resolution;
  }
  if (resolution.provided !== undefined) {
    const { extension, slot } = resolution.provided;
    return { label: resolution.label, slot: slotOf(...providedSlot(extension, slot)) };
  }
  return {
    ...resolution,
    message: resolution.message.replace(/^COMMENT ON /, "SECURITY LABEL ON "),
  };
};

/**
 * `database` with the labels of `comments` (its security label slots) set in `securityLabels`. A
 * label of an object that the model no longer holds, or of an extension that is not declared,
 * folds to none; a model without labels gets no key.
 */
export const foldSecurityLabels = (
  database: DatabaseSchema,
  comments: ReadonlyMap<string, string>,
): DatabaseSchema => {
  const entries = [...comments].flatMap(([slot, label]) => {
    const read = readLabelSlot(slot);
    return read === undefined ? [] : [{ label, ...read }];
  });
  if (!entries.length) {
    return database;
  }
  const targetOf = slotTargets(database);
  const items = entries
    .flatMap(({ label, provider, slot }): readonly DatabaseSecurityLabel[] => {
      const target = targetOf(slot);
      return target === undefined
        ? []
        : [{ label, ...(provider === undefined ? {} : { provider }), target }];
    })
    .sort((left, right) => compareCodePoints(securityLabelKey(left), securityLabelKey(right)));
  return items.length ? { ...database, securityLabels: items } : database;
};

// From the model back to the AST.

/** The `SECURITY LABEL` target of a model target, or none for an object the model does not hold. */
export const securityLabelTarget = (
  target: ModelTarget,
  model: DatabaseSchema,
): CommentTarget | undefined => {
  const find = <T extends { readonly identity: TableIdentity }>(
    items: readonly T[] | undefined,
    identity: TableIdentity,
  ) => (items ?? []).find((item) => tableKey(item.identity) === tableKey(identity));
  const named = (identity: TableIdentity) => ({
    name: identity.name,
    ...(identity.schema === undefined ? {} : { schema: identity.schema }),
  });
  switch (target.kind) {
    case "namespace":
      return { kind: "SCHEMA", name: target.identity.name };
    case "table": {
      const table = find(model.tables, target.identity);
      return table === undefined
        ? undefined
        : { kind: isForeignTable(table) ? "FOREIGN TABLE" : "TABLE", ...named(target.identity) };
    }
    case "column":
      return {
        column: target.column,
        kind: "COLUMN",
        table: target.table.name,
        ...(target.table.schema === undefined ? {} : { schema: target.table.schema }),
      };
    case "viewColumn":
      return {
        column: target.column,
        kind: "COLUMN",
        table: target.view.name,
        ...(target.view.schema === undefined ? {} : { schema: target.view.schema }),
      };
    case "view": {
      const view = find(model.views, target.identity);
      return view === undefined
        ? undefined
        : { kind: isMaterialized(view) ? "MATERIALIZED VIEW" : "VIEW", ...named(target.identity) };
    }
    case "sequence":
      return { kind: "SEQUENCE", ...named(target.identity) };
    case "enum":
    case "type":
      return { kind: "TYPE", ...named(target.identity) };
    case "domain":
      return { kind: "DOMAIN", ...named(target.identity) };
    case "function": {
      const fn = (model.functions ?? []).find(
        (item) =>
          functionKey(item) ===
          functionKey({ identity: target.identity, signature: target.signature }),
      );
      // A routine of an extension is written as `ROUTINE`, which names functions, procedures and aggregates.
      return fn === undefined
        ? {
            arguments: target.signature.map((value) => ({ type: typeSyntax(value) as TypeName })),
            kind: "ROUTINE",
            ...named(target.identity),
          }
        : functionTarget(fn);
    }
    case "eventTrigger":
      return { kind: "EVENT TRIGGER", name: target.name };
    case "language":
      return { kind: "LANGUAGE", name: target.name };
    case "publication":
      return { kind: "PUBLICATION", name: target.name };
    case "subscription":
      return { kind: "SUBSCRIPTION", name: target.name };
    default:
      return undefined;
  }
};

/** The `SECURITY LABEL` statements of a model's labels, in the order of `securityLabels`. */
export const securityLabelStatements = (model: DatabaseSchema): readonly SecurityLabel[] =>
  (model.securityLabels ?? []).flatMap((item) => {
    const target = securityLabelTarget(item.target, model);
    return target === undefined
      ? []
      : [
          {
            _tag: "SecurityLabel" as const,
            label: item.label,
            ...(item.provider === undefined ? {} : { provider: item.provider }),
            target,
          },
        ];
  });
