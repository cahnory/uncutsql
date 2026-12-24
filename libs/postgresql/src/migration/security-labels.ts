// Phase 12d of ADR 0029 Decision 3, after the comments of phase 12c (ADR 0073 Decisions 2.5, 13.5,
// 13.6): the `SECURITY LABEL` statements of a migration.
// - a label that is new or changed is written;
// - a label of an object that the plan creates, or drops and creates again, is written again,
//   because PostgreSQL dropped it with the object; so are the labels of the objects that a created
//   extension provides, an extension that is recreated included;
// - a removed label of an object that is kept is written `IS NULL`;
// - the label of an object that the plan drops, or whose extension it drops, is written as nothing.
import { functionKey, securityLabelKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  MigrationProcedure,
  CommentTarget as ModelTarget,
  TableIdentity,
} from "@uncutsql/core";

import { extensionByName, extensionFunctions, extensionType } from "../model/extensions/catalog.ts";
import { defaultExtension } from "../model/extensions/declarations.ts";
import { predefinedNamespaces, predefinedOption } from "../model/identity.ts";
import { securityLabelTarget } from "../model/security-labels.ts";
import { commentSlots } from "./comments.ts";
import type { CommentPhase } from "./comments.ts";
import type { MigrationOperation } from "./plan.ts";

type SetLabel = Extract<MigrationProcedure, { readonly _tag: "SetSecurityLabel" }>;

/** Whether `model` lists the object of `target`; `undefined` for a kind that no list holds. */
const listed = (model: DatabaseSchema, target: ModelTarget): boolean | undefined => {
  const has = (
    items: readonly { readonly identity: TableIdentity }[] | undefined,
    id: TableIdentity,
  ) => (items ?? []).some((item) => tableKey(item.identity) === tableKey(id));
  const named = (items: readonly { readonly name: string }[] | undefined, name: string) =>
    (items ?? []).some((item) => item.name === name);
  switch (target.kind) {
    case "namespace":
      return (
        named(model.namespaces, target.identity.name) ||
        predefinedNamespaces.includes(target.identity.name) ||
        (model.namespaces ?? []).some(
          (item) => item.name === target.identity.name && item.options?.[predefinedOption] === true,
        )
      );
    case "table":
      return has(model.tables, target.identity);
    case "column":
      return (
        model.tables
          .find((item) => tableKey(item.identity) === tableKey(target.table))
          ?.columns.some(
            (column) => column.key === target.column || column.name === target.column,
          ) ?? false
      );
    case "view":
      return has(model.views, target.identity);
    case "viewColumn":
      return has(model.views, target.view);
    case "sequence":
      return has(model.sequences, target.identity);
    case "enum":
      return has(model.enums, target.identity);
    case "type":
      return has(model.types, target.identity);
    case "domain":
      return has(model.domains, target.identity);
    case "function":
      return (model.functions ?? []).some(
        (item) =>
          functionKey(item) ===
          functionKey({ identity: target.identity, signature: target.signature }),
      );
    case "eventTrigger":
      return named(model.eventTriggers, target.name);
    case "language":
      return named(model.languages, target.name);
    case "publication":
      return named(model.publications, target.name);
    case "subscription":
      return named(model.subscriptions, target.name);
    default:
      return undefined;
  }
};

/** The extension of the models that provides the object of `target`, when no model lists it. */
export const providedBy = (
  target: ModelTarget,
  models: readonly DatabaseSchema[],
): string | undefined => {
  const extensions = new Set([
    defaultExtension.name,
    ...models.flatMap((model) => (model.extensions ?? []).map(({ name }) => name)),
  ]);
  switch (target.kind) {
    case "function":
      return extensionFunctions(target.identity.name).find(({ extension }) =>
        extensions.has(extension.name),
      )?.extension.name;
    case "type": {
      const provided = extensionType(target.identity.name)?.extension.name;
      return provided !== undefined && extensions.has(provided) ? provided : undefined;
    }
    case "language":
      return [...extensions].find(
        (name) =>
          (name === defaultExtension.name && target.name === defaultExtension.name) ||
          extensionByName(name)?.languages.some((language) => language.name === target.name) ===
            true,
      );
    default:
      return undefined;
  }
};

/** Phase 12d: the `SECURITY LABEL` statements, in the order of the after model's labels. */
export const securityLabelOperations = (phase: CommentPhase): readonly MigrationOperation[] => {
  const { after, before, procedures } = phase;
  const { created, slotOf } = commentSlots(phase);
  const sets = new Map(
    procedures.flatMap((procedure) =>
      procedure._tag === "SetSecurityLabel"
        ? [[securityLabelKey(procedure), procedure] as const]
        : [],
    ),
  );
  const renewed = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "CreateExtension" ? [procedure.extension.name] : [],
    ),
  );
  const dropped = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "DropExtension" ? [procedure.extension.name] : [],
    ),
  );
  /** The object is created, or created again, by the plan. */
  const isCreated = (target: ModelTarget): boolean => {
    const slot = slotOf(target);
    if (slot !== undefined && created.has(slot)) {
      return true;
    }
    if (target.kind === "viewColumn") {
      return created.has(slotOf({ identity: target.view, kind: "view" })!);
    }
    const owner = listed(after, target) === true ? undefined : providedBy(target, [before, after]);
    return owner !== undefined && renewed.has(owner);
  };
  const operations: MigrationOperation[] = [];
  const write = (target: ModelTarget, provider: string | undefined, label: string | undefined) => {
    const written = securityLabelTarget(target, after);
    if (written !== undefined) {
      operations.push({
        _tag: "SecurityLabelOn",
        target: written,
        ...(provider === undefined ? {} : { provider }),
        ...(label === undefined ? {} : { label }),
      });
    }
  };
  const kept = new Set<string>();
  for (const item of after.securityLabels ?? []) {
    const key = securityLabelKey(item);
    kept.add(key);
    const set = sets.get(key) as SetLabel | undefined;
    if (set?.after !== undefined || isCreated(item.target)) {
      write(item.target, item.provider, item.label);
    }
  }
  for (const [key, procedure] of sets) {
    if (kept.has(key) || procedure.after !== undefined) {
      continue;
    }
    const { target } = procedure;
    const owner = listed(after, target) === true ? undefined : providedBy(target, [before, after]);
    const gone =
      (listed(after, target) === false && owner === undefined) ||
      isCreated(target) ||
      (owner !== undefined && (dropped.has(owner) || renewed.has(owner)));
    if (!gone) {
      write(target, procedure.provider, undefined);
    }
  }
  return operations;
};
