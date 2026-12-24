// `COMMENT ON` and `SECURITY LABEL ON` of a role, database or tablespace (ADR 0074 Decisions 4.5
// and 8.4, planner decisions D9 and E1): kept in the cluster state, not in a comment slot. Only an
// object replay created keeps them; for any other target only the change is recorded.
import type { SchemaValue } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { clusterDatabaseScope, isCreatedDatabase, resolveDatabase } from "./databases.ts";
import { recordChange, roleScope } from "./role-statements.ts";
import type { ClusterDefinition } from "./role-statements.ts";
import { resolveRole } from "./roles.ts";
import { clusterTablespaceScope, isCreatedTablespace } from "./tablespace-statements.ts";
import type { TablespaceContext } from "./tablespace-statements.ts";
import { tablespaceKind } from "./tablespaces.ts";

const commentKey = "postgresql:comment";
const labelsKey = "postgresql:securityLabels";

interface StoredLabel {
  readonly label: string;
  readonly provider?: string;
}

/** A role, database or tablespace that a statement names and `resolveComment` resolved. */
export interface ClusterObject {
  readonly kind: "DATABASE" | "ROLE" | "TABLESPACE";
  readonly name: string;
}

/** Records the use of an external target, and returns the definition that keeps annotations. */
const keptDefinition = (
  context: TablespaceContext,
  { kind, name }: ClusterObject,
): {
  readonly definition: ClusterDefinition | undefined;
  readonly definitions: Map<string, ClusterDefinition | undefined>;
} => {
  const { cluster } = context;
  switch (kind) {
    case "ROLE": {
      const found = resolveRole(
        { allowsPublic: false, role: name, verb: "" },
        roleScope(cluster, context.externals),
      );
      if ("kind" in found && found.kind === "external") {
        context.use(name);
      }
      return { definition: cluster.roles.get(name), definitions: cluster.roles };
    }
    case "DATABASE": {
      const found = resolveDatabase(
        name,
        "",
        clusterDatabaseScope(cluster, context.databases.externals),
      );
      if ("kind" in found && found.kind === "external") {
        context.useDatabase(name);
      }
      const definition = cluster.databases.get(name);
      return {
        definition: isCreatedDatabase(definition) ? definition : undefined,
        definitions: cluster.databases,
      };
    }
    case "TABLESPACE": {
      const scope = clusterTablespaceScope(cluster, context.externalTablespaces);
      if (tablespaceKind(name, scope) === "external") {
        context.useTablespace(name);
      }
      const definition = cluster.tablespaces.get(name);
      return {
        definition: isCreatedTablespace(definition) ? definition : undefined,
        definitions: cluster.tablespaces,
      };
    }
  }
};

const annotate = (
  context: TablespaceContext,
  object: ClusterObject,
  edit: (definition: ClusterDefinition) => ClusterDefinition,
): void => {
  const { definition, definitions } = keptDefinition(context, object);
  if (definition !== undefined) {
    definitions.set(object.name, edit(definition));
  }
  recordChange(
    context.cluster,
    object.kind.toLowerCase() as Lowercase<ClusterObject["kind"]>,
    "alter",
    object.name,
  );
};

/** `COMMENT ON`: no text removes the comment. */
export const commentOnClusterObject = (
  context: TablespaceContext,
  object: ClusterObject,
  text: string | undefined,
): void =>
  annotate(context, object, (definition) => {
    const { [commentKey]: _, ...rest } = definition;
    return text === undefined ? rest : { ...rest, [commentKey]: text };
  });

/** `SECURITY LABEL ON`: one label per provider, as written; no label removes it. */
export const labelClusterObject = (
  context: TablespaceContext,
  object: ClusterObject,
  provider: string | undefined,
  label: string | undefined,
): void =>
  annotate(context, object, (definition) => {
    const { [labelsKey]: stored, ...rest } = definition;
    const labels = ((stored ?? []) as unknown as readonly StoredLabel[]).filter(
      (item) => item.provider !== provider,
    );
    if (label !== undefined) {
      labels.push({ label, ...(provider === undefined ? {} : { provider }) });
    }
    return labels.length === 0
      ? rest
      : {
          ...rest,
          [labelsKey]: labels.toSorted((left, right) =>
            compareCodePoints(left.provider ?? "", right.provider ?? ""),
          ) as unknown as SchemaValue,
        };
  });
