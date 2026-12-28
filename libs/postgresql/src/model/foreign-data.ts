import { foreignDataKey } from "@uncutsql/core";
import type { DatabaseExtension, DatabaseForeignData, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { AlterForeignDataWrapper, AlterServer } from "../codecs/foreign-data.ts";
import type { AlterOption, CreateOption } from "../codecs/options.ts";
import type { Statement } from "../codecs/schema.ts";
import { extensionByName } from "./extensions/catalog.ts";
import { declaresUnlistedExtension } from "./extensions/declarations.ts";
import type { LanguageFunctionShape } from "./function-calls.ts";
import { ownerOption } from "./identity.ts";

/*
 * Foreign data wrappers and servers (ADR 0073 Decisions 8.1, 8.2 and 8.4). A wrapper's definition
 * holds `postgresql:handler` and `postgresql:validator` as `{ name, schema }` references, a server's
 * `postgresql:wrapper` as `{ name }`, `postgresql:type` and `postgresql:version` as written, and the
 * owner under `postgresql:owner`. The options are the core `options` field, in written order. A
 * property equal to PostgreSQL's default (no handler, no validator, no type, no version) is absent.
 *
 * A user mapping (Decision 8.3) is keyed by its role and server. `role` is `PUBLIC`, `CURRENT_USER`
 * for `USER`, `CURRENT_ROLE`, `CURRENT_USER` and `SESSION_USER` of the migration role (after a role
 * switch `current-role.ts` names the role first), or a role name as written; its `definition` is empty.
 */

const handlerKey = "postgresql:handler";
const validatorKey = "postgresql:validator";
const wrapperKey = "postgresql:wrapper";
const typeKey = "postgresql:type";
const versionKey = "postgresql:version";

/** A wrapper or a server: the two kinds with a name of their own. */
export type NamedForeignData = Exclude<DatabaseForeignData, { readonly kind: "userMapping" }>;

/** A function a wrapper names, as the model records it. */
export type WrapperFunctionReference = { readonly name: string; readonly schema: string };

/** What `CREATE FOREIGN DATA WRAPPER … HANDLER` and `… VALIDATOR` ask of a function. */
export const wrapperFunctionShapes: {
  readonly handler: LanguageFunctionShape;
  readonly validator: LanguageFunctionShape;
} = {
  handler: {
    arguments: [],
    result: "fdw_handler",
    resultMessage: (name) => `function ${name} must return type fdw_handler`,
  },
  // The result of a validator is not checked.
  validator: { arguments: ["text[]", "oid"] },
};

/** A user mapping, as the model holds it. */
export type UserMapping = Extract<DatabaseForeignData, { readonly kind: "userMapping" }>;

/** The identity of the role of a user mapping: the words that denote the running role are one. */
export const mappingRole = (role: string): string =>
  role === "USER" || role === "CURRENT_ROLE" || role === "SESSION_USER" ? "CURRENT_USER" : role;

/** The key of the user mapping of `role` (as written) on `server` in the replay's `foreignData` map. */
export const userMappingId = (role: string, server: string): string =>
  foreignDataKey({ definition: {}, kind: "userMapping", role: mappingRole(role), server });

/** The model of `CREATE USER MAPPING`. */
export const userMappingModel = (
  role: string,
  server: string,
  options: readonly { readonly name: string; readonly value: string }[],
): UserMapping => ({
  definition: {},
  kind: "userMapping",
  ...(options.length === 0 ? {} : { options }),
  role: mappingRole(role),
  server,
});

/** `mapping` with its options replaced, or without the field when they are empty. */
export const mappingWithOptions = (
  mapping: UserMapping,
  options: readonly { readonly name: string; readonly value: string }[],
): UserMapping => {
  const { options: _options, ...rest } = mapping;
  return options.length === 0 ? rest : { ...rest, options };
};

/** The user mappings of `items` on the server `name`. */
export const serverMappings = (
  items: Iterable<DatabaseForeignData>,
  name: string,
): readonly UserMapping[] =>
  [...items].flatMap((item) => (item.kind === "userMapping" && item.server === name ? [item] : []));

/** The text of a user mapping in a message: `for "r" on server s` is PostgreSQL's `user mapping for "r"`. */
export const mappingName = (role: string): string => (role === "PUBLIC" ? "public" : role);

/** The key of the wrapper `name` in the replay's `foreignData` map. */
export const wrapperId = (name: string): string =>
  foreignDataKey({ definition: {}, kind: "foreignDataWrapper", name });

/** The key of the server `name` in the replay's `foreignData` map. */
export const serverId = (name: string): string =>
  foreignDataKey({ definition: {}, kind: "server", name });

/** Where a foreign data wrapper comes from. */
export type WrapperSource =
  | { readonly kind: "declared"; readonly wrapper: NamedForeignData }
  | { readonly extension: string; readonly kind: "extension" }
  | { readonly kind: "external" };

/** What the replay holds that names wrappers. */
export interface WrapperScope {
  /** Every declared extension, managed or external. */
  readonly extensions: readonly DatabaseExtension[];
  /** The external wrappers and servers (ADR 0073 Decision 17.2). */
  readonly externalForeignData: readonly DatabaseForeignData[];
  readonly foreignData: ReadonlyMap<string, DatabaseForeignData>;
}

/** Whether `name` is an external foreign data wrapper or server of `kind`. */
export const isExternalForeignData = (
  list: readonly DatabaseForeignData[],
  kind: "foreignDataWrapper" | "server",
  name: string,
): boolean => list.some((item) => item.kind === kind && item.name === name);

/** The catalog extension of `extensions` that creates the wrapper `name`. */
const extensionOf = (name: string, extensions: readonly DatabaseExtension[]): string | undefined =>
  extensions.find((extension) =>
    extensionByName(extension.name)?.foreignDataWrappers.some((wrapper) => wrapper.name === name),
  )?.name;

/** The wrapper `name` of the declarations before, a declared catalog extension's, or `undefined`. */
export const wrapperSource = (name: string, scope: WrapperScope): WrapperSource | undefined => {
  const declared = scope.foreignData.get(wrapperId(name));
  if (declared !== undefined && declared.kind !== "userMapping") {
    return { kind: "declared", wrapper: declared };
  }
  if (isExternalForeignData(scope.externalForeignData, "foreignDataWrapper", name)) {
    return { kind: "external" };
  }
  const extension = extensionOf(name, scope.extensions);
  return extension === undefined ? undefined : { extension, kind: "extension" };
};

/**
 * What a server's `FOREIGN DATA WRAPPER name` resolves to: a declared wrapper, one of a declared
 * catalog extension, `recorded` as written while an extension the catalog does not list is declared
 * (Decision 15.2 (b)), or `undeclared`.
 */
export const serverWrapper = (
  name: string,
  scope: WrapperScope,
): "declared" | "extension" | "external" | "recorded" | "undeclared" => {
  const source = wrapperSource(name, scope);
  if (source !== undefined) {
    return source.kind;
  }
  return declaresUnlistedExtension(scope.extensions) ? "recorded" : "undeclared";
};

/** The result of the options of one list. */
export type OptionsResult =
  | { readonly options: readonly { readonly name: string; readonly value: string }[] }
  | { readonly problem: { readonly code: "IncompatibleChange"; readonly message: string } };

/**
 * `transformGenericOptions` (`foreigncmds.c`): the options of `current` after `list`, one element at
 * a time. `ADD` of a present option is `option "x" provided more than once` (42710); `SET` and
 * `DROP` of a missing one are `option "x" not found` (42704). `SET` keeps the option's place. The
 * wrapper's validator, which PostgreSQL then runs, is not run (a known limit).
 */
export const applyOptions = (
  current: readonly { readonly name: string; readonly value: string }[],
  list: readonly (AlterOption | (CreateOption & { readonly action?: undefined }))[],
): OptionsResult => {
  const result = [...current];
  for (const element of list) {
    const at = result.findIndex((option) => option.name === element.name);
    const action = element.action ?? "ADD";
    if (action === "DROP") {
      if (at < 0) {
        return {
          problem: { code: "IncompatibleChange", message: `option "${element.name}" not found` },
        };
      }
      result.splice(at, 1);
    } else if (action === "SET") {
      if (at < 0) {
        return {
          problem: { code: "IncompatibleChange", message: `option "${element.name}" not found` },
        };
      }
      result[at] = { name: element.name, value: element.value! };
    } else if (at >= 0) {
      return {
        problem: {
          code: "IncompatibleChange",
          message: `option "${element.name}" provided more than once`,
        },
      };
    } else {
      result.push({ name: element.name, value: element.value! });
    }
  }
  return { options: result };
};

/** `item` with `options`, or without the field when they are empty (absent and `[]` are the same). */
const withOptions = (
  item: NamedForeignData,
  options: readonly { readonly name: string; readonly value: string }[],
): NamedForeignData => {
  const { options: _options, ...rest } = item;
  return options.length === 0 ? rest : { ...rest, options };
};

/** `item` with `definition` entries set, or removed when the value is `undefined`. */
const withDefinition = (
  item: NamedForeignData,
  changes: Readonly<Record<string, SchemaValue | undefined>>,
): NamedForeignData => {
  const definition: Record<string, SchemaValue> = { ...item.definition };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) {
      delete definition[key];
    } else {
      definition[key] = value;
    }
  }
  return { ...item, definition };
};

/** The model of `CREATE FOREIGN DATA WRAPPER`, with the functions it resolved and its options. */
export const wrapperModel = (
  name: string,
  functions: {
    readonly handler?: WrapperFunctionReference;
    readonly validator?: WrapperFunctionReference;
  },
  options: readonly { readonly name: string; readonly value: string }[],
): NamedForeignData =>
  withOptions(
    {
      definition: {
        ...(functions.handler === undefined ? {} : { [handlerKey]: functions.handler }),
        ...(functions.validator === undefined ? {} : { [validatorKey]: functions.validator }),
      },
      kind: "foreignDataWrapper",
      name,
    },
    options,
  );

/** The model of `CREATE SERVER`. */
export const serverModel = (
  name: string,
  wrapper: string,
  written: { readonly type?: string; readonly version?: string },
  options: readonly { readonly name: string; readonly value: string }[],
): NamedForeignData =>
  withOptions(
    {
      definition: {
        [wrapperKey]: { name: wrapper },
        ...(written.type === undefined ? {} : { [typeKey]: written.type }),
        ...(written.version === undefined ? {} : { [versionKey]: written.version }),
      },
      kind: "server",
      name,
    },
    options,
  );

/** `wrapper` after `ALTER FOREIGN DATA WRAPPER`, with the functions it resolved and its new options. */
export const alteredWrapper = (
  wrapper: NamedForeignData,
  statement: AlterForeignDataWrapper,
  functions: {
    readonly handler?: WrapperFunctionReference;
    readonly validator?: WrapperFunctionReference;
  },
  options: readonly { readonly name: string; readonly value: string }[],
): NamedForeignData =>
  withOptions(
    withDefinition(wrapper, {
      ...(statement.handler !== undefined || statement.noHandler === true
        ? { [handlerKey]: functions.handler }
        : {}),
      ...(statement.validator !== undefined || statement.noValidator === true
        ? { [validatorKey]: functions.validator }
        : {}),
    }),
    options,
  );

/** `server` after `ALTER SERVER`: `VERSION NULL` removes the version. */
export const alteredServer = (
  server: NamedForeignData,
  statement: AlterServer,
  options: readonly { readonly name: string; readonly value: string }[],
): NamedForeignData =>
  withOptions(
    withDefinition(
      server,
      statement.version !== undefined
        ? { [versionKey]: statement.version }
        : statement.versionNull === true
          ? { [versionKey]: undefined }
          : {},
    ),
    options,
  );

/** `item` owned by `role`; the words that denote the running role clear it. */
export const withForeignDataOwner = (
  item: NamedForeignData,
  role: string | undefined,
): NamedForeignData => withDefinition(item, { [ownerOption]: role });

/** `item` under another name; a server's wrapper is renamed with `renameWrapper`. */
export const renamedForeignData = (item: NamedForeignData, name: string): NamedForeignData => ({
  ...item,
  name,
});

/** The server `item` after its wrapper is renamed to `to`. */
export const withWrapperName = (item: NamedForeignData, to: string): NamedForeignData =>
  withDefinition(item, { [wrapperKey]: { name: to } });

const referenceOf = (value: unknown): WrapperFunctionReference | undefined =>
  isRecord(value) && typeof value["name"] === "string" && typeof value["schema"] === "string"
    ? { name: value["name"], schema: value["schema"] }
    : undefined;

/** The handler of a wrapper, as the model records it. */
const wrapperHandler = (item: DatabaseForeignData): WrapperFunctionReference | undefined =>
  referenceOf(item.definition[handlerKey]);

/** The validator of a wrapper, as the model records it. */
const wrapperValidator = (item: DatabaseForeignData): WrapperFunctionReference | undefined =>
  referenceOf(item.definition[validatorKey]);

/** The handler or the validator of a wrapper. */
export const wrapperReference = (
  item: DatabaseForeignData,
  role: "handler" | "validator",
): WrapperFunctionReference | undefined =>
  role === "handler" ? wrapperHandler(item) : wrapperValidator(item);

/** The wrapper a server names. */
const serverWrapperName = (item: DatabaseForeignData): string | undefined => {
  const wrapper = item.definition[wrapperKey];
  return isRecord(wrapper) && typeof wrapper["name"] === "string" ? wrapper["name"] : undefined;
};

/** The servers of `items` that use the wrapper `name`. */
export const wrapperServers = (
  items: Iterable<DatabaseForeignData>,
  name: string,
): readonly NamedForeignData[] =>
  [...items].flatMap((item) =>
    item.kind === "server" && serverWrapperName(item) === name ? [item] : [],
  );

/** Wrappers first, then servers, each by name: the model order. */
export const orderForeignData = (
  items: readonly DatabaseForeignData[],
): readonly DatabaseForeignData[] =>
  items.toSorted((left, right) =>
    compareCodePoints(foreignDataOrderKey(left), foreignDataOrderKey(right)),
  );

const foreignDataOrderKey = (item: DatabaseForeignData): string =>
  `${item.kind === "foreignDataWrapper" ? 0 : item.kind === "server" ? 1 : 2}${foreignDataKey(item)}`;

/** What `fromDatabaseSchema` writes for the wrappers and servers of a model. */
export interface ForeignDataWritten {
  /** The statements after every function, a server after its wrapper. */
  readonly early: readonly Statement[];
  /** The statements after the functions that read relations, which a wrapper's function is. */
  readonly late: readonly Statement[];
}

/**
 * The statements that write the wrappers and servers of `items`: `CREATE FOREIGN DATA WRAPPER`, then
 * its owner; `CREATE SERVER`, then its owner; `CREATE USER MAPPING`, after its server. A wrapper in `late` (one of its functions reads a
 * relation) goes with its servers to the late statements. A definition that is not the model of this
 * dialect is `{ error }`.
 */
export const foreignDataStatements = (
  items: readonly DatabaseForeignData[],
  late: ReadonlySet<string>,
): { readonly error: string } | ForeignDataWritten => {
  const wrappers: Statement[] = [];
  const servers: Statement[] = [];
  const lateWrappers: Statement[] = [];
  const lateServers: Statement[] = [];
  const mappings: Statement[] = [];
  const lateMappings: Statement[] = [];
  const wrapperOfServer = new Map(
    items.flatMap((item) => {
      const wrapper = item.kind === "server" ? serverWrapperName(item) : undefined;
      return item.kind === "server" && wrapper !== undefined ? [[item.name, wrapper] as const] : [];
    }),
  );
  for (const item of orderForeignData(items)) {
    if (item.kind === "userMapping") {
      const wrapper = wrapperOfServer.get(item.server);
      if (Object.keys(item.definition).length > 0) {
        return {
          error: `User mapping for ${item.role} on server ${item.server} has a definition PostgreSQL does not represent`,
        };
      }
      (wrapper !== undefined && late.has(wrapper) ? lateMappings : mappings).push({
        _tag: "CreateUserMapping",
        ...(item.options === undefined || item.options.length === 0
          ? {}
          : { options: item.options }),
        role: item.role,
        server: item.server,
      });
      continue;
    }
    const { definition } = item;
    const owner = definition[ownerOption];
    const own: Statement[] = [];
    const options =
      item.options === undefined || item.options.length === 0 ? {} : { options: item.options };
    if (item.kind === "foreignDataWrapper") {
      const handler = wrapperHandler(item);
      const validator = wrapperValidator(item);
      if (
        (definition[handlerKey] !== undefined && handler === undefined) ||
        (definition[validatorKey] !== undefined && validator === undefined) ||
        (owner !== undefined && typeof owner !== "string")
      ) {
        return {
          error: `Foreign-data wrapper ${item.name} has a definition PostgreSQL does not represent`,
        };
      }
      own.push({
        _tag: "CreateForeignDataWrapper",
        ...(handler === undefined ? {} : { handler }),
        name: item.name,
        ...options,
        ...(validator === undefined ? {} : { validator }),
      });
      if (typeof owner === "string") {
        own.push({ _tag: "AlterForeignDataWrapperOwner", name: item.name, role: owner });
      }
      (late.has(item.name) ? lateWrappers : wrappers).push(...own);
    } else {
      const wrapper = serverWrapperName(item);
      const type = definition[typeKey];
      const version = definition[versionKey];
      if (
        wrapper === undefined ||
        (type !== undefined && typeof type !== "string") ||
        (version !== undefined && typeof version !== "string") ||
        (owner !== undefined && typeof owner !== "string")
      ) {
        return { error: `Server ${item.name} has a definition PostgreSQL does not represent` };
      }
      own.push({
        _tag: "CreateServer",
        name: item.name,
        ...options,
        ...(type === undefined ? {} : { type }),
        ...(version === undefined ? {} : { version }),
        wrapper,
      });
      if (typeof owner === "string") {
        own.push({ _tag: "AlterServerOwner", name: item.name, role: owner });
      }
      (late.has(wrapper) ? lateServers : servers).push(...own);
    }
  }
  return {
    early: [...wrappers, ...servers, ...mappings],
    late: [...lateWrappers, ...lateServers, ...lateMappings],
  };
};

/**
 * The servers whose wrapper `extension` provides, with the wrapper: PostgreSQL's dependency of a
 * server is on its wrapper, which is a member of the extension (ADR 0073 Decision 14.4).
 */
export const extensionServers = (
  items: Iterable<DatabaseForeignData>,
  extension: string,
): readonly { readonly server: string; readonly wrapper: string }[] => {
  const provided = extensionByName(extension)?.foreignDataWrappers ?? [];
  return [...items].flatMap((item) => {
    const wrapper = item.kind === "server" ? serverWrapperName(item) : undefined;
    return item.kind === "server" &&
      wrapper !== undefined &&
      provided.some((entry) => entry.name === wrapper)
      ? [{ server: item.name, wrapper }]
      : [];
  });
};
