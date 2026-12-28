// The object of a model that a slot of the replay's `comments` map names, for what is attached to
// it: security labels and access lists (`label-slots.ts`).
import { functionKey, tableKey } from "@uncutsql/core";
import type { DatabaseSchema, CommentTarget as ModelTarget, TableIdentity } from "@uncutsql/core";

import { identitySequenceNameOf } from "../migration/names.ts";
import { serverId, wrapperId } from "./foreign-data.ts";
import { identityOfKey, namespaceIdentity } from "./identity.ts";
import { identitySequenceColumnOf } from "./label-slots.ts";

/** The function a `functionKey` names. */
const functionSlotTarget = (key: string): ModelTarget => {
  const [catalog, schema, name, signature] = JSON.parse(key) as [
    string | null,
    string | null,
    string,
    ModelTarget extends { signature: infer S } ? S : never,
  ];
  return {
    identity: identityOfKey(JSON.stringify([catalog, schema, name])),
    kind: "function",
    signature,
  };
};

/** The targets of `database`: none for a slot whose object it no longer holds. */
export const slotTargets = (database: DatabaseSchema) => {
  const keyed = <T extends { readonly identity: TableIdentity }>(items: readonly T[] | undefined) =>
    new Map((items ?? []).map((item) => [tableKey(item.identity), item]));
  const tables = keyed(database.tables);
  const views = keyed(database.views);
  const sequences = keyed(database.sequences);
  const enums = keyed(database.enums);
  const types = keyed(database.types);
  const domains = keyed(database.domains);
  const functions = new Map((database.functions ?? []).map((item) => [functionKey(item), item]));
  const named = (items: readonly { readonly name: string }[] | undefined) =>
    new Set((items ?? []).map((item) => item.name));
  const names = {
    eventTrigger: named(database.eventTriggers),
    language: named(database.languages),
    namespace: named(database.namespaces),
    publication: named(database.publications),
    subscription: named(database.subscriptions),
  };
  const foreign = (kind: "foreignDataWrapper" | "server") =>
    new Map(
      (database.foreignData ?? []).flatMap((item) =>
        item.kind === kind
          ? [[kind === "server" ? serverId(item.name) : wrapperId(item.name), item.name] as const]
          : [],
      ),
    );
  const wrappers = foreign("foreignDataWrapper");
  const servers = foreign("server");
  const extensions = named(database.extensions);
  const targetOf = (slot: readonly string[]): ModelTarget | undefined => {
    const [kind, key, member] = slot as [string, string, string];
    const sequenceColumn = identitySequenceColumnOf(kind);
    if (sequenceColumn !== undefined) {
      const table = tables.get(key);
      return table === undefined
        ? undefined
        : {
            column: sequenceColumn,
            kind: "column",
            table: { ...table.identity, name: identitySequenceNameOf(table, member) },
          };
    }
    switch (kind) {
      case "namespace":
        return names.namespace.has(key)
          ? { identity: namespaceIdentity(key), kind: "namespace" }
          : undefined;
      case "table":
      case "view":
      case "sequence":
      case "enum":
      case "type":
      case "domain": {
        const item = {
          domain: domains,
          enum: enums,
          sequence: sequences,
          table: tables,
          type: types,
          view: views,
        }[kind].get(key);
        return item === undefined ? undefined : { identity: item.identity, kind };
      }
      case "foreignDataWrapper":
      case "server": {
        const name = (kind === "server" ? servers : wrappers).get(key);
        return name === undefined ? undefined : { kind, name };
      }
      case "rowType": {
        const item = tables.get(key) ?? views.get(key);
        return item === undefined ? undefined : { identity: item.identity, kind: "type" };
      }
      case "identitySequence": {
        const table = tables.get(key);
        return table === undefined
          ? undefined
          : {
              identity: { ...table.identity, name: identitySequenceNameOf(table, member) },
              kind: "sequence",
            };
      }
      case "sequenceColumn": {
        const sequence = sequences.get(key);
        return sequence === undefined
          ? undefined
          : { column: member, kind: "column", table: sequence.identity };
      }
      // A built-in object is always there; a routine's key is its `functionKey`.
      case "builtin": {
        const [, builtin, id] = slot as [string, string, string];
        if (builtin === "language") {
          return { kind: "language", name: id };
        }
        return builtin === "type"
          ? { identity: { name: id, schema: "pg_catalog" }, kind: "type" }
          : functionSlotTarget(id);
      }
      case "column": {
        const table = tables.get(key);
        return table?.columns.some((column) => column.name === member)
          ? { column: member, kind: "column", table: table.identity }
          : undefined;
      }
      case "viewColumn": {
        const view = views.get(key);
        return view === undefined
          ? undefined
          : { column: member, kind: "viewColumn", view: view.identity };
      }
      case "function": {
        const fn = functions.get(key);
        return fn === undefined
          ? undefined
          : { identity: fn.identity, kind: "function", signature: fn.signature };
      }
      case "eventTrigger":
      case "language":
      case "publication":
      case "subscription":
        return names[kind].has(key) ? { kind, name: key } : undefined;
      case "provided": {
        const [, extension, provided, id] = slot as [string, string, string, string];
        if (!extensions.has(extension)) {
          return undefined;
        }
        switch (provided) {
          case "language":
            return { kind: "language", name: id };
          case "foreignDataWrapper":
            return { kind: "foreignDataWrapper", name: id };
          case "type":
            return { identity: identityOfKey(id), kind: "type" };
          case "table":
          case "view":
          case "sequence":
            return { identity: identityOfKey(id), kind: provided };
          case "column":
            return { column: slot[4]!, kind: "column", table: identityOfKey(id) };
          default:
            return functionSlotTarget(id);
        }
      }
      default:
        return undefined;
    }
  };
  return targetOf;
};
