// `GRANT` and `REVOKE` on the objects of the database in replay (ADR 0074 Decision 5.3, planner
// decisions F3 to F7). A list is an entry of the replay's `comments` map (`label-slots.ts`), absent
// when it is the default of its object. Messages and the order of the checks are those of PostgreSQL
// 18.7: `GRANTED BY`, every target, every grantee, the privileges, then each list, where PostgreSQL
// also refuses what it only sees once it opens the object. All targets change, or none.
import { functionKey, tableKey } from "@uncutsql/core";
import type { DatabaseSequence, DatabaseTable, SchemaValue, TableIdentity } from "@uncutsql/core";

import type { CommentTarget } from "../codecs/comment.ts";
import type { GrantPrivileges, PrivilegeTarget, RevokePrivileges } from "../codecs/grant.ts";
import type { TypeName } from "../codecs/type-name.ts";
import type { RunningRole } from "../documents.ts";
import { identitySequenceOf, identitySequences } from "../migration/names.ts";
import {
  accessPrivileges,
  privilegesOfColumn,
  privilegesOfRelation,
  relationPrivileges,
  replaceAccessRole,
  sameAccess,
} from "./access-lists.ts";
import type { AccessItem, AccessKind, AccessRefusal, RelationPrivileges } from "./access-lists.ts";
import {
  builtinFunctions,
  builtinInitialAccess,
  builtinLanguages,
  builtinTypes,
} from "./builtin-catalog.ts";
import type { BuiltinFunction } from "./builtin-catalog.ts";
import { relationKind, resolveComment, slotOf } from "./comments.ts";
import type { CommentState } from "./comments.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import {
  extensionByName,
  extensionFunctions,
  extensionRelation,
  extensionType,
} from "./extensions/catalog.ts";
import { extensionSchema } from "./extensions/declarations.ts";
import { isExternalForeignData, serverId, wrapperId, wrapperSource } from "./foreign-data.ts";
import { functionModel, isProcedure, resolveRoutine, typeSyntax } from "./functions.ts";
import { identityOfKey, relationIdentity } from "./identity.ts";
import {
  identitySequenceColumnKind,
  identitySequenceColumnOf,
  identitySequenceKind,
  privilegeSlot,
  providedSlot,
  readPrivilegeSlot,
} from "./label-slots.ts";
import { languageSource } from "./languages.ts";
import {
  accessOf,
  builtinRoutineAccess,
  builtinRoutines,
  builtinSignature,
  columnAccess,
  namespaceAccess,
  objectOwner,
  providedAccess,
  sequenceOwner,
  signatureLabel,
  typeOfLabel,
} from "./object-access.ts";
import type { Access } from "./object-access.ts";
import {
  actingRole,
  changeList,
  grantedByProblem,
  resolveGrantees,
  selectGrantor,
} from "./privilege-statements.ts";
import type { ActingRole } from "./privilege-statements.ts";
import { privilegeVerb } from "./privilege-targets.ts";
import { multirangeIdentity } from "./range-types.ts";
import type { ClusterState } from "./role-statements.ts";
import { viewColumns } from "./triggers.ts";

type PrivilegeStatement = GrantPrivileges | RevokePrivileges;

export interface ObjectPrivilegeContext {
  readonly cluster: ClusterState;
  /** The `comments` map of the replay, which holds the lists. */
  readonly comments: Map<string, string>;
  /** The role the statement runs as, after role switches. */
  readonly running?: RunningRole | undefined;
  readonly state: CommentState;
  /** Told each external role the statement resolved. */
  readonly useRole: (name: string) => void;
}

export interface ObjectPrivilegeRefusal {
  readonly code: string;
  readonly message: string;
}

/** Why a target is not one, without the statement the message starts with. */
interface Problem {
  readonly code: string;
  readonly reason: string;
}

const problem = (code: string, reason: string): Problem => ({ code, reason });

interface Relation {
  readonly access: Access;
  /** The slot of the column, or why it has none. */
  readonly column: (name: string) => Problem | string;
  /** Whether a list slot (without its first part) is that of a column of the relation. */
  readonly holdsColumn: (slot: readonly string[]) => boolean;
  readonly kind: "SEQUENCE" | "TABLE";
}

/** One object a statement names, resolved. */
interface Subject {
  readonly access: Access;
  /** What PostgreSQL refuses once it opens the object. */
  readonly check?: () => Problem | undefined;
  readonly kind: AccessKind;
  readonly relation?: Relation;
  readonly slot: string;
}

const ownerOfSequence = (state: CommentState, sequence: DatabaseSequence): string =>
  sequenceOwner(sequence, (table) => state.tables.get(tableKey(table)));

const external = (what: string): Problem =>
  problem(
    "ExternalObjectPrivilege",
    `${what}; the tool that owns it grants its privileges, so remove the statement`,
  );

const unmanaged = (schema: string): Problem =>
  external(`schema ${schema} is unmanaged: no CREATE SCHEMA declares it`);

const systemSchemas: ReadonlySet<string> = new Set(["information_schema", "pg_catalog"]);

/** The columns every table has besides its own. */
const systemColumns: ReadonlySet<string> = new Set([
  "cmax",
  "cmin",
  "ctid",
  "tableoid",
  "xmax",
  "xmin",
]);

/** The columns of a sequence, which column privileges may name. */
export const sequenceColumnNames: readonly string[] = ["is_called", "last_value", "log_cnt"];

const sequenceColumns: ReadonlySet<string> = new Set(sequenceColumnNames);

interface Written {
  readonly name: string;
  readonly schema?: string;
}

const writtenName = ({ name, schema }: Written): string =>
  schema === undefined ? name : `${schema}.${name}`;

/** The managed or external declaration of `extension` in `schema`. */
const declaredExtension = (
  state: CommentState,
  extension: string,
  schema: string,
): "external" | "managed" | undefined => {
  const inSchema = (item: CommentState["extensions"][number]) =>
    item.name === extension && extensionSchema(item) === schema;
  return state.extensions.some(inSchema)
    ? "managed"
    : state.externalExtensions.some(inSchema)
      ? "external"
      : undefined;
};

const ofExtension = (extension: string): Problem => external(`extension ${extension} is external`);

const undeclaredColumn = (relation: string, column: string): Problem =>
  problem("UndeclaredColumn", `column "${column}" of relation "${relation}" does not exist`);

/** A relation of `ON TABLE` or `ON SEQUENCE`. */
const resolveRelation = (
  state: CommentState,
  target: "SEQUENCE" | "TABLE",
  written: Written,
): Problem | Subject => {
  const identity = relationIdentity(written.schema, written.name);
  const schema = identity.schema!;
  const key = tableKey(identity);
  if (systemSchemas.has(schema)) {
    return external(`${schema}.${written.name} is a relation of the system`);
  }
  if (state.externalTables.some((table) => tableKey(table.identity) === key)) {
    return external(`${schema}.${written.name} is external`);
  }
  const relation = (
    kind: Relation["kind"],
    slot: string,
    owner: Access,
    columnSlot: (name: string) => Problem | string,
    holdsColumn: Relation["holdsColumn"],
  ): Subject => ({
    access: owner,
    ...(target === "SEQUENCE" && kind !== "SEQUENCE"
      ? {
          check: () => problem("WrongObjectKind", `"${writtenName(written)}" is not a sequence`),
        }
      : {}),
    kind,
    relation: { access: owner, column: columnSlot, holdsColumn, kind },
    slot,
  });
  const columnsOf =
    (kind: string, has: (name: string) => boolean) =>
    (name: string): Problem | string =>
      has(name) ? slotOf(kind, key, name) : undeclaredColumn(written.name, name);
  const holds = (kind: string) => (slot: readonly string[]) => slot[0] === kind && slot[1] === key;
  const table = state.tables.get(key);
  if (table !== undefined) {
    return relation(
      "TABLE",
      slotOf("table", key),
      accessOf("TABLE", objectOwner(table)),
      columnsOf(
        "column",
        (name) => systemColumns.has(name) || table.columns.some((column) => column.name === name),
      ),
      holds("column"),
    );
  }
  const view = state.views.get(key);
  if (view !== undefined) {
    return relation(
      "TABLE",
      slotOf("view", key),
      accessOf("TABLE", objectOwner(view)),
      // A view whose output names the declaration does not state accepts any column.
      columnsOf("viewColumn", (name) => viewColumns(view)?.has(name) ?? true),
      holds("viewColumn"),
    );
  }
  const sequence = state.sequences.get(key);
  if (sequence !== undefined) {
    return relation(
      "SEQUENCE",
      slotOf("sequence", key),
      accessOf("SEQUENCE", ownerOfSequence(state, sequence)),
      columnsOf("sequenceColumn", (name) => sequenceColumns.has(name)),
      holds("sequenceColumn"),
    );
  }
  const kind = relationKind(identity, state);
  if (kind === "an identity sequence") {
    for (const holder of state.tables.values()) {
      const column = identitySequenceOf([holder], key)?.column;
      if (column !== undefined) {
        return relation(
          "SEQUENCE",
          slotOf(identitySequenceKind, tableKey(holder.identity), column),
          accessOf("SEQUENCE", objectOwner(holder)),
          (name) =>
            sequenceColumns.has(name)
              ? slotOf(identitySequenceColumnKind(name), tableKey(holder.identity), column)
              : undeclaredColumn(written.name, name),
          (slot) =>
            identitySequenceColumnOf(slot[0]!) !== undefined &&
            slot[1] === tableKey(holder.identity) &&
            slot[2] === column,
        );
      }
    }
  }
  if (kind !== undefined) {
    return problem("WrongObjectKind", `"${writtenName(written)}" is an index`);
  }
  if (state.types.get(key)?.kind === "composite") {
    return problem("WrongObjectKind", `"${writtenName(written)}" is a composite type`);
  }
  const provided = extensionRelation(written.name);
  const declared =
    provided === undefined ? undefined : declaredExtension(state, provided.extension.name, schema);
  if (provided !== undefined && declared !== undefined) {
    const { extension, value } = provided;
    if (declared === "external") {
      return ofExtension(extension.name);
    }
    const ownKind = value.kind === "sequence" ? "SEQUENCE" : "TABLE";
    return relation(
      ownKind,
      slotOf(...providedSlot(extension.name, [value.kind.replace("materialized ", ""), key])),
      providedAccess(extension.name, ownKind, value.name),
      (name) =>
        (value.columns?.includes(name) ?? true)
          ? slotOf(...providedSlot(extension.name, ["column", key, name]))
          : undeclaredColumn(written.name, name),
      (slot) =>
        slot[0] === "provided" &&
        slot[1] === extension.name &&
        slot[2] === "column" &&
        slot[3] === key,
    );
  }
  return state.schemas.has(schema)
    ? problem(
        target === "SEQUENCE" ? "UndeclaredSequence" : "UndeclaredTable",
        `relation "${writtenName(written)}" does not exist`,
      )
    : unmanaged(schema);
};

/** A type of `ON TYPE` or `ON DOMAIN`. */
const resolveType = (
  state: CommentState,
  target: "DOMAIN" | "TYPE",
  written: Written,
): Problem | Subject => {
  const identity = relationIdentity(written.schema, written.name);
  const schema = identity.schema!;
  const key = tableKey(identity);
  const notDomain = () => problem("WrongObjectKind", `"${writtenName(written)}" is not a domain`);
  const subject = (kind: string, slot: string, access: Access): Subject => ({
    access,
    ...(target === "DOMAIN" && kind !== "domain" ? { check: notDomain } : {}),
    kind: "TYPE",
    slot,
  });
  const userTyped = (at: string): Access | undefined => {
    const item = state.enums.get(at) ?? state.types.get(at) ?? state.domains.get(at);
    const holder = item ?? state.tables.get(at) ?? state.views.get(at);
    return holder === undefined ? undefined : accessOf("TYPE", objectOwner(holder));
  };
  const access = userTyped(key);
  if (access !== undefined) {
    const kind = state.enums.has(key)
      ? "enum"
      : state.types.has(key)
        ? "type"
        : state.domains.has(key)
          ? "domain"
          : "rowType";
    return subject(kind, slotOf(kind, key), access);
  }
  const refused = (reason: string): Subject => ({
    access: accessOf("TYPE", "CURRENT_USER"),
    check: () => problem("IncompatibleChange", reason),
    kind: "TYPE",
    slot: slotOf("builtin", "type", written.name),
  });
  const multiranges = [...state.types.values()].filter((type) => type.kind === "range");
  if (multiranges.some((type) => tableKey(multirangeIdentity(type)) === key)) {
    return refused("cannot set privileges of multirange types");
  }
  if (state.externalEnums.has(key)) {
    return external(`type ${writtenName(written)} is external`);
  }
  if (state.externalTables.some((table) => tableKey(table.identity) === key)) {
    return external(`type ${writtenName(written)} is external`);
  }
  const provided = extensionType(written.name);
  if (provided !== undefined) {
    const declared = declaredExtension(state, provided.extension.name, schema);
    if (declared !== undefined) {
      return declared === "external"
        ? ofExtension(provided.extension.name)
        : subject(
            "provided",
            slotOf(...providedSlot(provided.extension.name, ["type", key])),
            providedAccess(provided.extension.name, "TYPE", written.name),
          );
    }
  }
  const catalog = written.schema === undefined || written.schema === "pg_catalog";
  const builtin = catalog ? builtinTypes().find((type) => type.name === written.name) : undefined;
  if (builtin !== undefined) {
    if (builtin.typtype === "m") {
      return refused("cannot set privileges of multirange types");
    }
    if (written.name.startsWith("_") && builtin.element !== undefined) {
      return refused("cannot set privileges of array types");
    }
    return subject(
      "builtin",
      slotOf("builtin", "type", written.name),
      accessOf("TYPE", "CURRENT_USER", builtinInitialAccess("TYPE", written.name)),
    );
  }
  if (
    written.name.startsWith("_") &&
    userTyped(tableKey(relationIdentity(written.schema, written.name.slice(1)))) !== undefined
  ) {
    return refused("cannot set privileges of array types");
  }
  if (systemSchemas.has(schema)) {
    return external(`type ${writtenName(written)} is a type of the system`);
  }
  return state.schemas.has(schema)
    ? problem("UndeclaredType", `type "${writtenName(written)}" does not exist`)
    : unmanaged(schema);
};

type RoutineKind = "FUNCTION" | "PROCEDURE" | "ROUTINE";

const routineSubject = (slot: string, access: Access): Subject => ({
  access,
  kind: "FUNCTION",
  slot,
});

const builtinSubject = (builtin: BuiltinFunction): Subject => {
  const key = functionKey({
    identity: relationIdentity("pg_catalog", builtin.name),
    signature: builtinSignature(builtin),
  });
  return routineSubject(slotOf("builtin", "function", key), builtinRoutineAccess(builtin));
};

/** A routine of `ON FUNCTION`, `PROCEDURE` or `ROUTINE`. */
const resolveRoutineTarget = (
  state: CommentState,
  kind: RoutineKind,
  routine: Extract<PrivilegeTarget, { readonly kind: RoutineKind }>["routines"][number],
): Problem | Subject => {
  const { arguments: listed, name, schema: writtenSchema } = routine;
  const model = (schema: string | undefined) =>
    functionModel({
      _tag: "CreateFunction",
      arguments: (listed ?? []).map(({ mode, type }) => ({
        type: type as TypeName,
        ...(mode === "OUT" ? { mode } : {}),
      })),
      name,
      options: [],
      orReplace: false,
      ...(schema === undefined ? {} : { schema }),
    });
  const { function: wanted, problems } = model(writtenSchema);
  if (problems.length > 0) {
    return problem(problems[0]!.code, problems[0]!.message);
  }
  const schema = wanted.identity.schema!;
  const types = wanted.signature.map((type) => dataTypeLabel(type as unknown as DataType));
  const label = `${writtenName(routine)}(${types.join(", ")})`;
  const noun = kind === "PROCEDURE" ? "procedure" : "function";
  const wrongKind = (procedure: boolean, written: string): Problem | undefined =>
    kind === "ROUTINE" || (kind === "PROCEDURE") === procedure
      ? undefined
      : problem("WrongObjectKind", `${written} is not a ${noun}`);
  const notFound = () =>
    problem(
      "UndeclaredFunction",
      listed === undefined
        ? `could not find a ${noun} named "${writtenName(routine)}"`
        : `${noun} ${label} does not exist`,
    );
  const ambiguous = () =>
    problem("AmbiguousFunctionCall", `${noun} name "${writtenName(routine)}" is not unique`);
  const lookup = resolveRoutine(
    state.functions,
    {
      name,
      ...(listed === undefined ? {} : { arguments: listed }),
      ...(writtenSchema === undefined ? {} : { schema: writtenSchema }),
    },
    kind,
  );
  if ("found" in lookup) {
    return routineSubject(
      slotOf("function", lookup.key),
      accessOf("FUNCTION", objectOwner(lookup.found)),
    );
  }
  const { code, reason } = lookup.problem;
  if (code !== "UndeclaredFunction") {
    return problem(code, code === "WrongObjectKind" ? `${label} is not a ${noun}` : reason);
  }
  const named = (item: { readonly identity: TableIdentity; readonly name: string }) =>
    item.name === name && item.identity.schema === schema;
  if (
    state.externalFunctions.some((item) =>
      listed === undefined ? named(item) : functionKey(item) === functionKey(wanted),
    )
  ) {
    return external(`function ${label} is external`);
  }
  const signature = listed === undefined ? undefined : wanted.signature;
  const inputs = signature?.map(signatureLabel).join(",");
  const overloads = extensionFunctions(name).filter(
    ({ extension, value }) =>
      declaredExtension(state, extension.name, schema) !== undefined &&
      (inputs === undefined || value.arguments.join(",") === inputs),
  );
  const [provided] = overloads;
  if (provided !== undefined) {
    if (overloads.length > 1) {
      return ambiguous();
    }
    const { extension, value } = provided;
    if (declaredExtension(state, extension.name, schema) === "external") {
      return ofExtension(extension.name);
    }
    const key = functionKey({
      identity: wanted.identity,
      signature: signature ?? value.arguments.map(typeOfLabel),
    });
    return routineSubject(
      slotOf(...providedSlot(extension.name, ["function", key])),
      providedAccess(extension.name, "FUNCTION", name, value.arguments),
    );
  }
  if (writtenSchema === undefined || writtenSchema === "pg_catalog") {
    const builtins = builtinRoutines(name, signature);
    const [builtin] = builtins;
    if (builtin !== undefined) {
      if (builtins.length > 1) {
        return ambiguous();
      }
      const inSignature = builtinSignature(builtin);
      const wrong = wrongKind(
        builtin.kind === "procedure",
        `${name}(${inSignature.map(signatureLabel).join(", ")})`,
      );
      if (wrong !== undefined) {
        return wrong;
      }
      return builtinSubject(builtin);
    }
  }
  return state.schemas.has(schema) ? notFound() : unmanaged(schema);
};

/** A schema, language, wrapper or server. */
export const resolveNamed = (
  state: CommentState,
  kind: "FOREIGN DATA WRAPPER" | "FOREIGN SERVER" | "LANGUAGE" | "SCHEMA",
  name: string,
): Problem | Subject => {
  const missing = (code: string, noun: string) => problem(code, `${noun} "${name}" does not exist`);
  switch (kind) {
    case "SCHEMA": {
      const namespace = state.namespaces.get(name);
      if (namespace !== undefined) {
        return {
          access: namespaceAccess(name, namespace),
          kind: "SCHEMA",
          slot: slotOf("namespace", name),
        };
      }
      const resolution = resolveComment({ kind: "SCHEMA", name } as CommentTarget, state);
      return systemSchemas.has(name) ||
        ("code" in resolution && resolution.code === "ExternalObjectComment")
        ? unmanaged(name)
        : missing("UndeclaredNamespace", "schema");
    }
    case "LANGUAGE": {
      const scope = {
        extensions: [...state.extensions, ...state.externalExtensions],
        languages: state.languages,
      };
      const source = languageSource(name, scope);
      if (source === undefined) {
        return missing("UndeclaredLanguage", "language");
      }
      const declared = state.languages.get(name);
      // `plpgsql` is present without a declaration.
      const extension =
        source.kind === "extension" &&
        state.extensions.some((item) => item.name === source.extension)
          ? source.extension
          : undefined;
      if (
        source.kind === "extension" &&
        extension === undefined &&
        state.externalExtensions.some((item) => item.name === source.extension)
      ) {
        return ofExtension(source.extension);
      }
      const trusted =
        source.kind === "declared"
          ? declared?.definition["postgresql:trusted"] === true
          : (builtinLanguages().find((item) => item.name === name)?.trusted ??
            (source.kind === "extension" &&
              extensionByName(source.extension)?.languages.some((item) => item.name === name)));
      const access =
        source.kind === "declared"
          ? accessOf("LANGUAGE", objectOwner(declared))
          : extension === undefined
            ? accessOf("LANGUAGE", "CURRENT_USER", builtinInitialAccess("LANGUAGE", name))
            : providedAccess(extension, "LANGUAGE", name);
      return {
        access,
        ...(trusted === false
          ? { check: () => problem("IncompatibleChange", `language "${name}" is not trusted`) }
          : {}),
        kind: "LANGUAGE",
        slot:
          source.kind === "declared"
            ? slotOf("language", name)
            : extension === undefined
              ? slotOf("builtin", "language", name)
              : slotOf(...providedSlot(extension, ["language", name])),
      };
    }
    case "FOREIGN DATA WRAPPER": {
      const source = wrapperSource(name, {
        extensions: [...state.extensions, ...state.externalExtensions],
        externalForeignData: state.externalForeignData,
        foreignData: state.foreignData,
      });
      if (source === undefined) {
        return missing("UndeclaredForeignDataWrapper", "foreign-data wrapper");
      }
      if (source.kind === "external") {
        return external(`foreign-data wrapper ${name} is external`);
      }
      if (source.kind === "declared") {
        return {
          access: accessOf("FOREIGN DATA WRAPPER", objectOwner(source.wrapper)),
          kind: "FOREIGN DATA WRAPPER",
          slot: slotOf("foreignDataWrapper", wrapperId(name)),
        };
      }
      return state.externalExtensions.some((item) => item.name === source.extension)
        ? ofExtension(source.extension)
        : {
            access: providedAccess(source.extension, "FOREIGN DATA WRAPPER", name),
            kind: "FOREIGN DATA WRAPPER",
            slot: slotOf(...providedSlot(source.extension, ["foreignDataWrapper", name])),
          };
    }
    case "FOREIGN SERVER": {
      const server = state.foreignData.get(serverId(name));
      if (server?.kind === "server") {
        return {
          access: accessOf("FOREIGN SERVER", objectOwner(server)),
          kind: "FOREIGN SERVER",
          slot: slotOf("server", serverId(name)),
        };
      }
      return isExternalForeignData(state.externalForeignData, "server", name)
        ? external(`server ${name} is external`)
        : missing("UndeclaredServer", "server");
    }
  }
};

type ObjectTarget = Exclude<
  PrivilegeTarget,
  { readonly kind: "DATABASE" | "LARGE OBJECT" | "PARAMETER" | "TABLESPACE" }
>;

type SchemaTarget = Extract<ObjectTarget, { readonly schemas: readonly string[] }>;

type NamedKind = Exclude<ObjectTarget, SchemaTarget>["kind"];

/** The kind of the objects an `ALL … IN SCHEMA` covers, as a named target writes it. */
const schemaKinds: Readonly<Record<SchemaTarget["kind"], NamedKind>> = {
  "ALL FUNCTIONS": "FUNCTION",
  "ALL PROCEDURES": "PROCEDURE",
  "ALL ROUTINES": "ROUTINE",
  "ALL SEQUENCES": "SEQUENCE",
  "ALL TABLES": "TABLE",
};

const targetKinds: Readonly<Record<Exclude<NamedKind, "TABLE">, AccessKind>> = {
  DOMAIN: "TYPE",
  "FOREIGN DATA WRAPPER": "FOREIGN DATA WRAPPER",
  "FOREIGN SERVER": "FOREIGN SERVER",
  FUNCTION: "FUNCTION",
  LANGUAGE: "LANGUAGE",
  PROCEDURE: "FUNCTION",
  ROUTINE: "FUNCTION",
  SCHEMA: "SCHEMA",
  SEQUENCE: "SEQUENCE",
  TYPE: "TYPE",
};

/** Whether the target names objects of the database, which `changeObjectPrivileges` models. */
export const isObjectPrivileges = (
  statement: PrivilegeStatement,
): statement is PrivilegeStatement & { readonly target: ObjectTarget } =>
  !["DATABASE", "LARGE OBJECT", "PARAMETER", "TABLESPACE"].includes(statement.target.kind);

/** The catalog entries of the managed extensions installed in `schema`. */
const managedIn = (state: CommentState, schema: string) =>
  state.extensions.flatMap((item) => {
    const entry = extensionSchema(item) === schema ? extensionByName(item.name) : undefined;
    return entry === undefined ? [] : [entry];
  });

/** A catalog argument type as a statement writes it; an extension's type has its plain name. */
const writtenType = (label: string): TypeName =>
  (typeSyntax(typeOfLabel(label)) ??
    (label.endsWith("[]")
      ? { dimensions: [{}], name: label.slice(0, -2) }
      : { name: label })) as TypeName;

/** The routines of `ALL FUNCTIONS | PROCEDURES | ROUTINES IN SCHEMA`. */
const schemaRoutines = (
  state: CommentState,
  kind: RoutineKind,
  schema: string,
): readonly (Problem | Subject)[] => {
  const keeps = (procedure: boolean) => kind === "ROUTINE" || (kind === "PROCEDURE") === procedure;
  const declared =
    schema === "pg_catalog"
      ? builtinFunctions()
          .filter((fn) => keeps(fn.kind === "procedure"))
          .map(builtinSubject)
      : [...state.functions]
          .filter(([, fn]) => fn.identity.schema === schema && keeps(isProcedure(fn)))
          .map(([key, fn]) =>
            routineSubject(slotOf("function", key), accessOf("FUNCTION", objectOwner(fn))),
          );
  // An extension of the catalog provides functions and aggregates only.
  const provided = keeps(false)
    ? managedIn(state, schema).flatMap((extension) =>
        extension.functions.map((value) =>
          resolveRoutineTarget(state, "FUNCTION", {
            arguments: value.arguments.map((label) => ({ type: writtenType(label) })),
            name: value.name,
            schema,
          }),
        ),
      )
    : [];
  return [...declared, ...provided];
};

/** The relations of `ALL TABLES | SEQUENCES IN SCHEMA`. */
const schemaRelations = (
  state: CommentState,
  kind: "SEQUENCE" | "TABLE",
  schema: string,
): readonly (Problem | Subject)[] => {
  const inSchema = (items: Iterable<{ readonly identity: TableIdentity }>) =>
    [...items].filter((item) => item.identity.schema === schema);
  const declared =
    kind === "TABLE"
      ? inSchema([...state.tables.values(), ...state.views.values()]).map(
          (item) => item.identity.name,
        )
      : [
          ...inSchema(state.sequences.values()).map((item) => item.identity.name),
          ...identitySequences(inSchema(state.tables.values()) as DatabaseTable[]).map(
            (item) => item.name,
          ),
        ];
  const provided = managedIn(state, schema).flatMap((extension) =>
    extension.relations
      .filter((value) => (value.kind === "sequence") === (kind === "SEQUENCE"))
      .map((value) => value.name),
  );
  return [...new Set([...declared, ...provided])].map((name) =>
    resolveRelation(state, kind, { name, schema }),
  );
};

/** What `ALL … IN SCHEMA` covers: the objects the schema holds at the statement (F8). */
const resolveSchemaObjects = (
  state: CommentState,
  kind: SchemaTarget["kind"],
  schema: string,
): readonly (Problem | Subject)[] => {
  const named = schemaKinds[kind] as RoutineKind | "SEQUENCE" | "TABLE";
  const routines = named !== "SEQUENCE" && named !== "TABLE";
  // Replay records no privilege on a temporary object.
  if (schema === "pg_temp") {
    return [];
  }
  if (systemSchemas.has(schema) && !(routines && schema === "pg_catalog")) {
    return [external(`the objects of schema ${schema} belong to the system`)];
  }
  if (schema !== "pg_catalog") {
    const found = resolveNamed(state, "SCHEMA", schema);
    if ("code" in found) {
      return [found];
    }
  }
  return named === "SEQUENCE" || named === "TABLE"
    ? schemaRelations(state, named, schema)
    : schemaRoutines(state, named, schema);
};

const resolveTargets = (
  state: CommentState,
  target: ObjectTarget,
): readonly (Problem | Subject)[] => {
  if ("schemas" in target) {
    return target.schemas.flatMap((schema) => resolveSchemaObjects(state, target.kind, schema));
  }
  switch (target.kind) {
    case "SEQUENCE":
    case "TABLE": {
      const { kind } = target;
      return target.objects.map((item) => resolveRelation(state, kind, item));
    }
    case "DOMAIN":
    case "TYPE": {
      const { kind } = target;
      return target.objects.map((item) => resolveType(state, kind, item));
    }
    case "FUNCTION":
    case "PROCEDURE":
    case "ROUTINE": {
      const { kind } = target;
      return target.routines.map((item) => resolveRoutineTarget(state, kind, item));
    }
    default: {
      const { kind } = target;
      return target.names.map((name) => resolveNamed(state, kind, name));
    }
  }
};

/** The lists a statement is changing, by slot. */
interface Lists {
  readonly changed: Map<string, readonly AccessItem[] | undefined>;
  readonly comments: ReadonlyMap<string, string>;
}

const listOf = (lists: Lists, slot: string): readonly AccessItem[] | undefined => {
  if (lists.changed.has(slot)) {
    return lists.changed.get(slot);
  }
  const held = lists.comments.get(privilegeSlot(slot));
  return held === undefined ? undefined : (JSON.parse(held) as readonly AccessItem[]);
};

/** The slots of the columns of a relation that hold a list. */
const listedColumns = (lists: Lists, relation: Relation): readonly string[] => {
  const slots = new Set(
    [...lists.comments.keys()].flatMap((key) => {
      const slot = readPrivilegeSlot(key);
      return slot === undefined ? [] : [JSON.stringify(slot)];
    }),
  );
  lists.changed.forEach((_, slot) => slots.add(slot));
  return [...slots].filter((slot) => relation.holdsColumn(JSON.parse(slot) as readonly string[]));
};

interface Change {
  /** The current role when it can grant as itself. */
  readonly acting: ActingRole | undefined;
  readonly grantees: readonly string[];
  readonly lists: Lists;
  readonly statement: PrivilegeStatement;
}

/**
 * Changes the list of one object, a default list having no entry. A column takes the grant options
 * of `relationItems`, the list of its relation, with its own.
 */
const changeSlot = (
  { acting, grantees, lists, statement }: Change,
  slot: string,
  { fallback, owner }: Access,
  privileges: readonly string[],
  relationItems: readonly AccessItem[] = [],
): Problem | undefined => {
  const before = listOf(lists, slot) ?? fallback;
  const chosen = selectGrantor(acting, [...relationItems, ...before], owner, privileges);
  const items = changeList(statement, before, { ...chosen, grantees, owner });
  if ("code" in items) {
    return problem(items.code, items.message);
  }
  lists.changed.set(slot, sameAccess(items, fallback) ? undefined : items);
  return undefined;
};

const failed = (value: readonly string[] | AccessRefusal): value is AccessRefusal =>
  "code" in value;

/** A relation and its columns (F7): a revoke on the relation also revokes on its columns. */
const changeRelation = (
  change: Change,
  slot: string,
  relation: Relation,
  written: RelationPrivileges,
): Problem | undefined => {
  const { lists, statement } = change;
  const { kind } = relation;
  const onRelation = privilegesOfRelation(kind, written.relation);
  if (failed(onRelation)) {
    return problem(onRelation.code, onRelation.message);
  }
  // The columns read the list of the relation as it was before the statement.
  const relationItems = listOf(lists, slot) ?? relation.access.fallback;
  if (onRelation.length > 0) {
    const refused = changeSlot(change, slot, relation.access, onRelation);
    if (refused !== undefined) {
      return refused;
    }
    if (statement._tag === "RevokePrivileges") {
      // PostgreSQL revokes on the columns what it revokes on the relation.
      const { owner } = relation.access;
      const revoked = selectGrantor(change.acting, relationItems, owner, onRelation).privileges;
      const onColumns = revoked.filter((name) => !failed(privilegesOfColumn("TABLE", name)));
      for (const column of listedColumns(lists, relation)) {
        const access = columnAccess(owner);
        const inner = changeSlot(change, column, access, onColumns, relationItems);
        if (inner !== undefined) {
          return inner;
        }
      }
    }
  }
  for (const { columns, name } of written.columns) {
    const onColumn = privilegesOfColumn(kind, name);
    if (failed(onColumn)) {
      return problem(onColumn.code, onColumn.message);
    }
    for (const column of columns) {
      const columnSlot = relation.column(column);
      if (typeof columnSlot !== "string") {
        return columnSlot;
      }
      const access = columnAccess(relation.access.owner);
      const refused = changeSlot(change, columnSlot, access, onColumn, relationItems);
      if (refused !== undefined) {
        return refused;
      }
    }
  }
  return undefined;
};

export const changeObjectPrivileges = (
  context: ObjectPrivilegeContext,
  statement: PrivilegeStatement & { readonly target: ObjectTarget },
): ObjectPrivilegeRefusal | undefined => {
  const { comments, state } = context;
  const { target } = statement;
  const verb = privilegeVerb(statement);
  const refused = ({ code, reason }: Problem): ObjectPrivilegeRefusal => ({
    code,
    message: `${verb}: ${reason}`,
  });
  const { cluster, running } = context;
  const grantedBy = grantedByProblem(statement.grantedBy, state.roles, verb, running?.current);
  if (grantedBy !== undefined) {
    return grantedBy;
  }
  const subjects: Subject[] = [];
  for (const found of resolveTargets(state, target)) {
    if ("code" in found) {
      return refused(found);
    }
    subjects.push(found);
  }
  const resolved = resolveGrantees(statement, state.roles, verb);
  if ("code" in resolved) {
    return resolved;
  }
  const kind = "schemas" in target ? schemaKinds[target.kind] : target.kind;
  // `ON TABLE` reads the privileges of relations, every other target those of its kind.
  const written =
    kind === "TABLE"
      ? relationPrivileges(statement.privileges)
      : accessPrivileges(targetKinds[kind], statement.privileges);
  if ("code" in written) {
    return refused(problem(written.code, written.message));
  }
  const change: Change = {
    acting: actingRole(cluster, running),
    grantees: resolved.grantees,
    lists: { changed: new Map(), comments },
    statement,
  };
  for (const subject of subjects) {
    const refusal =
      subject.check?.() ??
      (kind === "TABLE"
        ? changeRelation(change, subject.slot, subject.relation!, written as RelationPrivileges)
        : changeSlot(change, subject.slot, subject.access, written as readonly string[]));
    if (refusal !== undefined) {
      return refused(refusal);
    }
  }
  for (const [slot, items] of change.lists.changed) {
    if (items === undefined) {
      comments.delete(privilegeSlot(slot));
    } else {
      comments.set(privilegeSlot(slot), JSON.stringify(items));
    }
  }
  resolved.external.forEach(context.useRole);
  return undefined;
};

/** The access of a built-in or extension object, from the catalogs. */
const catalogAccess = (slot: readonly string[]): Access | undefined => {
  if (slot[0] === "builtin") {
    const [, kind, id] = slot as [string, string, string];
    if (kind === "language") {
      return accessOf("LANGUAGE", "CURRENT_USER", builtinInitialAccess("LANGUAGE", id));
    }
    if (kind === "type") {
      return accessOf("TYPE", "CURRENT_USER", builtinInitialAccess("TYPE", id));
    }
    const [, , name, signature] = JSON.parse(id) as [null, string, string, readonly SchemaValue[]];
    const [builtin] = builtinRoutines(name, signature);
    return builtin === undefined ? undefined : builtinRoutineAccess(builtin);
  }
  const [, extension, kind, id] = slot as [string, string, string, string];
  switch (kind) {
    case "column":
      return columnAccess("CURRENT_USER");
    case "language":
      return providedAccess(extension, "LANGUAGE", id);
    case "foreignDataWrapper":
      return providedAccess(extension, "FOREIGN DATA WRAPPER", id);
    case "function": {
      const [, , name, signature] = JSON.parse(id) as [
        null,
        string,
        string,
        readonly SchemaValue[],
      ];
      return providedAccess(extension, "FUNCTION", name, signature.map(signatureLabel));
    }
    case "type":
      return providedAccess(extension, "TYPE", identityOfKey(id).name);
    default:
      return providedAccess(
        extension,
        kind === "sequence" ? "SEQUENCE" : "TABLE",
        identityOfKey(id).name,
      );
  }
};

/** The owner and the default list of the object of a list slot, as the state has it. */
export const slotAccess = (state: CommentState, slot: readonly string[]): Access | undefined => {
  const [kind, key] = slot as [string, string];
  const owned = (of: AccessKind, item: Parameters<typeof objectOwner>[0]) =>
    item === undefined ? undefined : accessOf(of, objectOwner(item));
  const column = (access: Access | undefined) =>
    access === undefined ? undefined : columnAccess(access.owner);
  const sequence = () => {
    const item = state.sequences.get(key);
    return item === undefined ? undefined : accessOf("SEQUENCE", ownerOfSequence(state, item));
  };
  if (identitySequenceColumnOf(kind) !== undefined) {
    return column(owned("SEQUENCE", state.tables.get(key)));
  }
  switch (kind) {
    case "builtin":
    case "provided":
      return catalogAccess(slot);
    case "table":
      return owned("TABLE", state.tables.get(key));
    case "view":
      return owned("TABLE", state.views.get(key));
    case "column":
      return column(owned("TABLE", state.tables.get(key)));
    case "viewColumn":
      return column(owned("TABLE", state.views.get(key)));
    case "sequence":
      return sequence();
    case "sequenceColumn":
      return column(sequence());
    case identitySequenceKind:
      return owned("SEQUENCE", state.tables.get(key));
    case "rowType":
      return owned("TYPE", state.tables.get(key) ?? state.views.get(key));
    case "enum":
    case "type":
    case "domain":
      return owned(
        "TYPE",
        { domain: state.domains, enum: state.enums, type: state.types }[kind].get(key),
      );
    case "function":
      return owned("FUNCTION", state.functions.get(key));
    case "language":
      return owned("LANGUAGE", state.languages.get(key));
    case "foreignDataWrapper":
      return owned("FOREIGN DATA WRAPPER", state.foreignData.get(key));
    case "server":
      return owned("FOREIGN SERVER", state.foreignData.get(key));
    case "namespace": {
      const item = state.namespaces.get(key);
      return item === undefined ? undefined : namespaceAccess(key, item);
    }
    default:
      return undefined;
  }
};

/** The owner of the target of every recorded list, by the key of the list. */
export const listOwners = (
  comments: ReadonlyMap<string, string>,
  state: CommentState,
): ReadonlyMap<string, string> => {
  const owners = new Map<string, string>();
  for (const key of comments.keys()) {
    const slot = readPrivilegeSlot(key);
    const access = slot === undefined ? undefined : slotAccess(state, slot);
    if (access !== undefined) {
      owners.set(key, access.owner);
    }
  }
  return owners;
};

/**
 * Rewrites the lists of the targets whose owner a statement changed, as `aclnewowner` does (F10).
 * A list equal to the new owner's default goes.
 */
export const followOwners = (
  comments: Map<string, string>,
  state: CommentState,
  before: ReadonlyMap<string, string>,
): void => {
  for (const [key, owner] of before) {
    const text = comments.get(key);
    const access = text === undefined ? undefined : slotAccess(state, readPrivilegeSlot(key)!);
    if (access === undefined || access.owner === owner) {
      continue;
    }
    const items = replaceAccessRole(JSON.parse(text!) as AccessItem[], owner, access.owner);
    if (sameAccess(items, access.fallback)) {
      comments.delete(key);
    } else {
      comments.set(key, JSON.stringify(items));
    }
  }
};
