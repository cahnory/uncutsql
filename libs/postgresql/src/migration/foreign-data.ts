// Foreign data in a migration (ADR 0073 Decision 2.5). A wrapper is written after the functions it
// names, a server after its wrapper, a user mapping after its server; drops go in reverse.
// PostgreSQL changes in place the handler, validator, options and owner of a wrapper, the version,
// options and owner of a server, and the options of a user mapping. Any other change (a server's
// type or wrapper, a mapping's role) is another object: a drop and a create, with the user mappings
// of a server that is dropped. None of these objects holds local data.

import { foreignDataKey } from "@uncutsql/core";
import type { DatabaseForeignData } from "@uncutsql/core";

import type { QualifiedName } from "../codecs/create-table/clauses.ts";
import type { AlterForeignDataWrapper, AlterServer } from "../codecs/foreign-data.ts";
import type { AlterOption } from "../codecs/options.ts";
import {
  foreignDataStatements,
  orderForeignData,
  wrapperReference,
} from "../model/foreign-data.ts";
import type { NamedForeignData } from "../model/foreign-data.ts";
import { ownerOption } from "../model/identity.ts";
import type { MigrationOperation } from "./plan.ts";

type Options = NonNullable<DatabaseForeignData["options"]>;

const ownerOf = (item: DatabaseForeignData): string | undefined => {
  const owner = item.definition[ownerOption];
  return typeof owner === "string" ? owner : undefined;
};

const serverWrapperOf = (item: DatabaseForeignData): string | undefined => {
  const wrapper = item.definition["postgresql:wrapper"];
  return typeof wrapper === "object" && wrapper !== null && "name" in wrapper
    ? String(wrapper.name)
    : undefined;
};

const textOf = (item: DatabaseForeignData, key: string): unknown => item.definition[key];

/** `OPTIONS (DROP …, SET …, ADD …)` from `before` to `after`, or `undefined` when they are equal. */
const optionChanges = (
  before: Options | undefined,
  after: Options | undefined,
): readonly AlterOption[] | undefined => {
  const was = new Map((before ?? []).map((option) => [option.name, option.value]));
  const wanted = new Map((after ?? []).map((option) => [option.name, option.value]));
  const changes: AlterOption[] = [
    ...[...was.keys()]
      .filter((name) => !wanted.has(name))
      .map((name): AlterOption => ({ action: "DROP", name })),
    ...[...wanted]
      .filter(([name, value]) => was.has(name) && was.get(name) !== value)
      .map(([name, value]): AlterOption => ({ action: "SET", name, value })),
    ...[...wanted]
      .filter(([name]) => !was.has(name))
      .map(([name, value]): AlterOption => ({ action: "ADD", name, value })),
  ];
  return changes.length === 0 ? undefined : changes;
};

const referenceName = (
  item: NamedForeignData,
  role: "handler" | "validator",
): QualifiedName | undefined => {
  const reference = wrapperReference(item, role);
  return reference === undefined ? undefined : { name: reference.name, schema: reference.schema };
};

const sameReference = (left: QualifiedName | undefined, right: QualifiedName | undefined) =>
  left?.name === right?.name && left?.schema === right?.schema;

/** The statements that create `item` (and set its owner), as the model writes it. */
const creation = (item: DatabaseForeignData): readonly MigrationOperation[] => {
  const written = foreignDataStatements([item], new Set());
  if ("error" in written) {
    return [];
  }
  return written.early.flatMap((statement): MigrationOperation[] => {
    switch (statement._tag) {
      case "CreateForeignDataWrapper":
      case "CreateServer":
      case "CreateUserMapping":
        return [{ _tag: "CreateForeignData", definition: statement }];
      case "AlterForeignDataWrapperOwner":
      case "AlterServerOwner":
        return [{ _tag: "AlterForeignData", statement }];
      default:
        return [];
    }
  });
};

const dropOf = (item: DatabaseForeignData): MigrationOperation =>
  item.kind === "userMapping"
    ? { _tag: "DropForeignData", kind: "userMapping", role: item.role, server: item.server }
    : { _tag: "DropForeignData", kind: item.kind, name: item.name };

const ownerOperation = (
  before: NamedForeignData,
  after: NamedForeignData,
): readonly MigrationOperation[] =>
  ownerOf(before) === ownerOf(after)
    ? []
    : [
        {
          _tag: "AlterForeignData",
          statement:
            after.kind === "server"
              ? {
                  _tag: "AlterServerOwner",
                  name: after.name,
                  role: ownerOf(after) ?? "CURRENT_USER",
                }
              : {
                  _tag: "AlterForeignDataWrapperOwner",
                  name: after.name,
                  role: ownerOf(after) ?? "CURRENT_USER",
                },
        },
      ];

const wrapperChange = (
  before: NamedForeignData,
  after: NamedForeignData,
): readonly MigrationOperation[] => {
  const handler = [referenceName(before, "handler"), referenceName(after, "handler")] as const;
  const validator = [
    referenceName(before, "validator"),
    referenceName(after, "validator"),
  ] as const;
  const options = optionChanges(before.options, after.options);
  const statement: AlterForeignDataWrapper = {
    _tag: "AlterForeignDataWrapper",
    name: after.name,
    ...(sameReference(...handler)
      ? {}
      : handler[1] === undefined
        ? { noHandler: true as const }
        : { handler: handler[1] }),
    ...(options === undefined ? {} : { options }),
    ...(sameReference(...validator)
      ? {}
      : validator[1] === undefined
        ? { noValidator: true as const }
        : { validator: validator[1] }),
  };
  return [
    ...(Object.keys(statement).length > 2
      ? [{ _tag: "AlterForeignData", statement } satisfies MigrationOperation]
      : []),
    ...ownerOperation(before, after),
  ];
};

const serverChange = (
  before: NamedForeignData,
  after: NamedForeignData,
): readonly MigrationOperation[] => {
  const options = optionChanges(before.options, after.options);
  const was = textOf(before, "postgresql:version");
  const now = textOf(after, "postgresql:version");
  const statement: AlterServer = {
    _tag: "AlterServer",
    name: after.name,
    ...(options === undefined ? {} : { options }),
    ...(was === now
      ? {}
      : typeof now === "string"
        ? { version: now }
        : { versionNull: true as const }),
  };
  return [
    ...(Object.keys(statement).length > 2
      ? [{ _tag: "AlterForeignData", statement } satisfies MigrationOperation]
      : []),
    ...ownerOperation(before, after),
  ];
};

/** What a migration does to the foreign data. */
export interface ForeignDataOperations {
  /**
   * What the after model adds or changes, in dependency order, each with the wrapper it belongs
   * to (a wrapper is `undefined` for its own and its servers' own operations when it is not one a
   * declared wrapper: the wrapper of a catalog extension).
   */
  readonly creates: readonly {
    readonly operation: MigrationOperation;
    readonly wrapper: string | undefined;
  }[];
  /** What the before model removes or recreates: mappings, servers, then wrappers. */
  readonly drops: readonly MigrationOperation[];
}

/**
 * The operations of the foreign data. A server whose type or wrapper changes is dropped with its
 * mappings and created again with the mappings of the after model.
 */
export const foreignDataOperations = ({
  after,
  before,
}: {
  readonly after: readonly DatabaseForeignData[];
  readonly before: readonly DatabaseForeignData[];
}): ForeignDataOperations => {
  const old = new Map(before.map((item) => [foreignDataKey(item), item]));
  const next = new Map(after.map((item) => [foreignDataKey(item), item]));
  const wrapperOfServer = new Map(
    after.flatMap((item) => {
      const wrapper = item.kind === "server" ? serverWrapperOf(item) : undefined;
      return item.kind === "server" && wrapper !== undefined ? [[item.name, wrapper] as const] : [];
    }),
  );
  /** The servers dropped and created again, and those removed: their before mappings go first. */
  const recreated = new Set<string>();
  const removedServers = new Set<string>();
  for (const [key, item] of old) {
    if (item.kind !== "server") {
      continue;
    }
    const kept = next.get(key);
    if (kept === undefined) {
      removedServers.add(item.name);
    } else if (
      serverWrapperOf(item) !== serverWrapperOf(kept) ||
      textOf(item, "postgresql:type") !== textOf(kept, "postgresql:type")
    ) {
      recreated.add(item.name);
    }
  }
  const drops: MigrationOperation[] = [];
  const dropped = [...old.values()].filter((item) => {
    if (item.kind === "userMapping") {
      return (
        !next.has(foreignDataKey(item)) ||
        removedServers.has(item.server) ||
        recreated.has(item.server)
      );
    }
    return item.kind === "server"
      ? removedServers.has(item.name) || recreated.has(item.name)
      : !next.has(foreignDataKey(item));
  });
  const rank = (item: DatabaseForeignData) =>
    item.kind === "userMapping" ? 0 : item.kind === "server" ? 1 : 2;
  drops.push(...dropped.toSorted((left, right) => rank(left) - rank(right)).map(dropOf));
  const creates: { operation: MigrationOperation; wrapper: string | undefined }[] = [];
  const add = (wrapper: string | undefined, operations: readonly MigrationOperation[]): void => {
    for (const operation of operations) {
      creates.push({ operation, wrapper });
    }
  };
  for (const item of orderForeignData(after)) {
    const key = foreignDataKey(item);
    const was = old.get(key);
    if (item.kind === "userMapping") {
      const wrapper = wrapperOfServer.get(item.server);
      if (was === undefined || recreated.has(item.server)) {
        add(wrapper, creation(item));
      } else if (was.kind === "userMapping") {
        const options = optionChanges(was.options, item.options);
        if (options !== undefined) {
          add(wrapper, [
            {
              _tag: "AlterForeignData",
              statement: {
                _tag: "AlterUserMapping",
                options,
                role: item.role,
                server: item.server,
              },
            },
          ]);
        }
      }
    } else if (item.kind === "server") {
      const wrapper = serverWrapperOf(item);
      if (was === undefined || was.kind === "userMapping" || recreated.has(item.name)) {
        add(wrapper, creation(item));
      } else {
        add(wrapper, serverChange(was, item));
      }
    } else if (was === undefined || was.kind === "userMapping") {
      add(item.name, creation(item));
    } else {
      add(item.name, wrapperChange(was, item));
    }
  }
  return { creates, drops };
};
