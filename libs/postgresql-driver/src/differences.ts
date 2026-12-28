// Object-level differences of two catalog fingerprints (ADR 0032 Decision 4).
import type { CatalogFingerprint, CatalogValue } from "./catalog.ts";

type Entry = keyof CatalogFingerprint;
type Row = Readonly<Record<string, CatalogValue>>;

/** The relation a row belongs to: `[schema, name]`. */
type Parent = readonly [CatalogValue, CatalogValue];

interface Shape {
  /** Column, or reader, of each attribute by its printed name, in printing order. */
  readonly attributes: Readonly<Record<string, string | ((row: Row) => CatalogValue)>>;
  /** The columns that identify the object. */
  readonly key: (row: Row) => readonly CatalogValue[];
  readonly kind: (row: Row, relationKind: (parent: Parent) => string) => string;
  readonly name: (row: Row) => string;
  /** The relation whose `missing` or `unexpected` line stands for this row. */
  readonly parent?: (row: Row) => Parent | undefined;
  /**
   * An entry that lists only the objects with something to say: a row on one side only is a change
   * of the object, not a missing or unexpected one, and reads against these values.
   */
  readonly unlisted?: Row;
}

const relationKinds: Readonly<Record<string, string>> = {
  c: "composite type",
  f: "foreign table",
  i: "index",
  m: "materialized view",
  p: "partitioned table",
  r: "table",
  S: "sequence",
  v: "view",
};

const constraintKinds: Readonly<Record<string, string>> = {
  c: "check constraint",
  cl: "collation",
  dc: "domain check constraint",
  dd: "domain default",
  f: "foreign key",
  n: "not-null constraint",
  p: "primary key",
  u: "unique constraint",
  x: "exclusion constraint",
};

const columns = (...names: readonly string[]) => ({
  key: (row: Row) => names.map((name) => row[name] ?? null),
  name: (row: Row) => names.map((name) => String(row[name])).join("."),
});

const parentOf =
  (relation: string) =>
  (row: Row): Parent => [row["schema"] ?? null, row[relation] ?? null];

const sameNames = (...names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, name]));

const sequenceParameters = sameNames("type", "start", "increment", "min", "max", "cache", "cycle");

/** Comments on these kinds belong to the relation `schema.name`. */
const relationComments: ReadonlySet<string> = new Set([
  "column",
  "constraint",
  "index",
  "materialized view",
  "relation",
  "sequence",
  "table",
  "trigger",
  "view",
]);

const commentName = (row: Row): string => {
  const kind = String(row["kind"]);
  if (kind === "schema" || kind === "extension" || kind === "language") {
    return String(row["name"]);
  }
  const name = `${row["schema"]}.${row["name"]}`;
  if (kind === "function" || kind === "operator") {
    return `${name}(${row["sub"] ?? ""})`;
  }
  return row["sub"] === null ? name : `${name}.${row["sub"]}`;
};

/** The objects of an access list that go with a relation. */
const relationLists: ReadonlySet<string> = new Set([
  "column",
  "sequence",
  "table",
  "view",
  "viewColumn",
]);

const listedKinds: Readonly<Record<string, string>> = {
  foreignDataWrapper: "foreign data wrapper",
  namespace: "schema",
  viewColumn: "column",
};

/** The entries, in the order of their lines. */
/* oxlint-disable perfectionist/sort-objects -- the key order is the line order */
const shapes: Readonly<Record<Entry, Shape>> = {
  schemas: { ...columns("name"), attributes: sameNames("role"), kind: () => "schema" },
  extensions: {
    ...columns("name"),
    attributes: sameNames("schema", "version"),
    kind: () => "extension",
  },
  enums: { ...columns("schema", "name"), attributes: sameNames("labels"), kind: () => "type" },
  relations: {
    ...columns("schema", "name"),
    attributes: sameNames("persistence", "method", "tablespace"),
    key: (row) => [row["kind"] ?? null, row["schema"] ?? null, row["name"] ?? null],
    kind: (row) => relationKinds[String(row["kind"])] ?? "relation",
  },
  columns: {
    ...columns("schema", "relation", "name"),
    attributes: {
      ...sameNames("position", "type", "dimensions"),
      "not null": "notNull",
      ...sameNames("identity", "generated", "collation", "default"),
    },
    kind: () => "column",
    parent: parentOf("relation"),
  },
  constraints: {
    ...columns("schema", "table", "name"),
    attributes: sameNames("definition"),
    key: (row) => ["type", "schema", "table", "name"].map((name) => row[name] ?? null),
    kind: (row) => constraintKinds[String(row["type"])] ?? "constraint",
    parent: parentOf("table"),
  },
  indexes: {
    ...columns("schema", "name"),
    attributes: sameNames("table", "definition", "tablespace"),
    kind: () => "index",
    parent: parentOf("name"),
  },
  identitySequences: {
    ...columns("schema", "table", "column"),
    // The name is state (ADR 0056 Decision 2.9): a sequence keeps it under renames.
    attributes: { ...sameNames("name", "persistence"), ...sequenceParameters },
    kind: () => "identity sequence of column",
    parent: parentOf("table"),
  },
  sequences: {
    ...columns("schema", "name"),
    attributes: {
      ...sequenceParameters,
      ...sameNames("role"),
      owner: (row) =>
        row["ownerTable"] === null || row["ownerTable"] === undefined
          ? null
          : `${row["ownerSchema"]}.${row["ownerTable"]}.${row["ownerColumn"]}`,
    },
    kind: () => "sequence",
    parent: parentOf("name"),
  },
  functions: {
    ...columns("schema", "name", "identityArguments"),
    attributes: {
      ...sameNames("arguments", "result", "language", "kind", "volatility", "strict"),
      "security definer": "securityDefiner",
      ...sameNames("leakproof", "parallel", "cost", "rows"),
      "returns set": "returnsSet",
      ...sameNames("configuration", "body", "support", "role", "transforms"),
      "object file": "objectFile",
      "SQL body": "sqlBody",
    },
    kind: () => "function",
    name: (row) => `${row["schema"]}.${row["name"]}(${row["identityArguments"]})`,
  },
  languages: {
    ...columns("name"),
    attributes: sameNames("handler", "inline", "validator", "trusted", "role"),
    kind: () => "language",
  },
  accessMethods: {
    ...columns("name"),
    attributes: sameNames("kind", "handler"),
    kind: () => "access method",
  },
  conversions: {
    ...columns("schema", "name"),
    attributes: { for: "source", to: "destination", ...sameNames("default", "function", "role") },
    kind: () => "conversion",
  },
  operators: {
    ...columns("schema", "name", "left", "right"),
    attributes: sameNames(
      "function",
      "commutator",
      "negator",
      "restrict",
      "join",
      "hashes",
      "merges",
      "role",
    ),
    kind: () => "operator",
    name: (row) => `${row["schema"]}.${row["name"]}(${row["left"]}, ${row["right"]})`,
  },
  foreignData: {
    ...columns("kind", "name"),
    attributes: sameNames("detail", "role"),
    name: (row) => String(row["name"]),
    kind: (row) => (row["kind"] === "mapping" ? "user mapping" : `foreign data ${row["kind"]}`),
  },
  foreignTables: {
    ...columns("kind", "schema", "name", "sub"),
    attributes: sameNames("detail"),
    kind: (row) => (row["kind"] === "column" ? "foreign table column options" : "foreign table"),
    name: (row) => `${row["schema"]}.${row["name"]}${row["sub"] === "" ? "" : `.${row["sub"]}`}`,
  },
  publications: {
    ...columns("name"),
    attributes: sameNames("detail", "role"),
    kind: () => "publication",
  },
  publicationMembers: {
    ...columns("publication", "schema", "table"),
    attributes: { columns: "columns", "row filter": "hasWhere" },
    kind: () => "member",
    name: (row) => `${row["schema"]}.${row["table"]} of publication ${row["publication"]}`,
    parent: parentOf("table"),
  },
  subscriptions: {
    ...columns("name"),
    attributes: sameNames("detail", "role"),
    kind: () => "subscription",
  },
  textSearch: {
    ...columns("kind", "schema", "name"),
    attributes: sameNames("detail", "role"),
    kind: (row) => `text search ${row["kind"]}`,
    name: (row) => `${row["schema"]}.${row["name"]}`,
  },
  operatorFamilies: {
    ...columns("kind", "schema", "name", "method", "member"),
    attributes: sameNames("detail", "role"),
    kind: (row) =>
      row["kind"] === "family"
        ? "operator family"
        : row["kind"] === "class"
          ? "operator class"
          : `${row["kind"]} member of operator family`,
    name: (row) =>
      `${row["schema"]}.${row["name"]} USING ${row["method"]}${row["member"] === "" ? "" : ` ${row["member"]}`}`,
  },
  casts: {
    ...columns("source", "target"),
    attributes: sameNames("function", "method", "context"),
    kind: () => "cast",
    name: (row) => `from ${row["source"]} to ${row["target"]}`,
  },
  transforms: {
    ...columns("type", "language"),
    attributes: { "FROM SQL": "fromSql", "TO SQL": "toSql" },
    kind: () => "transform",
    name: (row) => `for ${row["type"]} language ${row["language"]}`,
  },
  statistics: {
    ...columns("schema", "name"),
    attributes: {
      table: (row) => `${row["tableSchema"]}.${row["table"]}`,
      ...sameNames("terms", "kinds", "target", "role"),
    },
    // Listed even when its table is gone: its schema and name are its own.
    kind: () => "statistics",
  },
  triggers: {
    ...columns("schema", "table", "name"),
    attributes: sameNames("definition", "enabled", "extensions"),
    kind: () => "trigger",
    parent: parentOf("table"),
  },
  views: {
    ...columns("schema", "name"),
    attributes: {
      ...sameNames("definition", "options", "defaults"),
      "access method": "method",
      ...sameNames("tablespace"),
      "clustered index": "clustered",
      ...sameNames("role", "extensions"),
      "column properties": "columnProperties",
    },
    kind: (row, relationKind) => relationKind(parentOf("name")(row)),
    parent: parentOf("name"),
  },
  // The migration role owns an object that has no row.
  owners: {
    ...columns("kind", "schema", "name"),
    attributes: sameNames("role"),
    kind: (row) => String(row["kind"]),
    name: (row) => `${row["schema"]}.${row["name"]}`,
    // A domain or collation shares no name space with relations.
    parent: (row) =>
      row["kind"] === "domain" || row["kind"] === "collation" ? undefined : parentOf("name")(row),
    unlisted: { role: null },
  },
  // An object that has no row has the default list.
  privileges: {
    attributes: { privileges: "items" },
    key: (row) =>
      ["object", "schema", "name", "column", "arguments"].map((name) => row[name] ?? null),
    kind: (row) => `privileges on ${listedKinds[String(row["object"])] ?? row["object"]}`,
    name: (row) => {
      const name = [row["schema"], row["name"], row["column"]]
        .filter((part) => part !== null && part !== undefined)
        .join(".");
      return row["object"] === "function" ? `${name}(${row["arguments"]})` : name;
    },
    parent: (row) => (relationLists.has(String(row["object"])) ? parentOf("name")(row) : undefined),
    unlisted: { items: null },
  },
  // An entry that has no row is the built-in default, or nothing in a schema.
  defaultPrivileges: {
    attributes: { privileges: "items" },
    key: (row) => ["role", "schema", "objects"].map((name) => row[name] ?? null),
    kind: () => "default privileges",
    name: (row) => {
      const objects = row["objects"] === "largeObjects" ? "large objects" : row["objects"];
      const schema = row["schema"] === null ? "" : ` in schema ${row["schema"]}`;
      return `for role ${row["role"]}${schema} on ${objects}`;
    },
    unlisted: { items: null },
  },
  comments: {
    attributes: { text: "comment" },
    key: (row) =>
      row["kind"] === "extension" || row["kind"] === "language"
        ? [row["kind"], row["name"] ?? null]
        : ["kind", "schema", "name", "sub"].map((name) => row[name] ?? null),
    kind: (row) => `comment on ${row["kind"]}`,
    name: commentName,
    parent: (row) =>
      relationComments.has(String(row["kind"])) ? parentOf("name")(row) : undefined,
  },
  securityLabels: {
    attributes: sameNames("label"),
    key: (row) =>
      ["provider", "kind", "schema", "name", "column", "argTypes"].map((name) => row[name] ?? null),
    kind: (row) => `security label on ${row["kind"]}`,
    name: (row) =>
      [row["schema"], row["name"], row["column"]]
        .filter((part) => part !== null && part !== undefined)
        .join("."),
  },
};
/* oxlint-enable perfectionist/sort-objects */

const identify = (values: readonly CatalogValue[]) => JSON.stringify(values);

/** An entry's rows by object. Rows written before the entry existed have none. */
const keyed = (fingerprint: CatalogFingerprint, entry: Entry): ReadonlyMap<string, Row> =>
  new Map((fingerprint[entry] ?? []).map((row) => [identify(shapes[entry].key(row)), row]));

/**
 * The relations of `side` that `other` lacks, with the indexes of those relations: their
 * sub-objects are not listed again.
 */
const goneRelations = (
  side: CatalogFingerprint,
  other: CatalogFingerprint,
): { readonly indexes: ReadonlySet<string>; readonly relations: ReadonlySet<string> } => {
  const present = keyed(other, "relations");
  const relations = new Set(
    [...keyed(side, "relations")].flatMap(([key, row]) =>
      present.has(key) ? [] : [identify(parentOf("name")(row))],
    ),
  );
  const indexes = new Set<string>();
  for (const row of side.indexes ?? []) {
    if (relations.has(identify(parentOf("table")(row)))) {
      indexes.add(identify(parentOf("name")(row)));
    }
  }
  return { indexes, relations };
};

const printed = (value: CatalogValue) => (value === null || value === "" ? "none" : String(value));

const printable = (value: string) => !/[\r\n]/.test(value) && [...value].length <= 60;

const attributeChanges = (shape: Shape, expected: Row, actual: Row): readonly string[] =>
  Object.entries(shape.attributes).flatMap(([attribute, read]) => {
    const value = (row: Row) => (typeof read === "string" ? (row[read] ?? null) : read(row));
    if (value(expected) === value(actual)) {
      return [];
    }
    const live = printed(value(actual));
    const recorded = printed(value(expected));
    return [
      printable(live) && printable(recorded)
        ? `${attribute} ${live} instead of ${recorded}`
        : attribute,
    ];
  });

/** UTF-8 byte order is code-point order. */
const compare = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

/**
 * One line per object that differs between the `expected` fingerprint and the `actual` (live) one:
 * `missing`, `unexpected` or `changed`, ordered by entry, then name. A missing or unexpected
 * relation stands for its sub-objects.
 */
export const describeDifferences = (
  expected: CatalogFingerprint,
  actual: CatalogFingerprint,
): readonly string[] => {
  const missing = goneRelations(expected, actual);
  const unexpected = goneRelations(actual, expected);
  const kindsIn = (fingerprint: CatalogFingerprint) =>
    new Map(
      (fingerprint.relations ?? []).map((row) => [
        identify(parentOf("name")(row)),
        relationKinds[String(row["kind"])] ?? "relation",
      ]),
    );
  const expectedKinds = kindsIn(expected);
  const actualKinds = kindsIn(actual);
  // The enum types of one side only: their own lines stand for the owner rows.
  const enumsBefore = keyed(expected, "enums");
  const enumsAfter = keyed(actual, "enums");
  const oneSidedEnum = (row: Row) => {
    const id = identify([row["schema"] ?? null, row["name"] ?? null]);
    return enumsBefore.has(id) !== enumsAfter.has(id);
  };

  return (Object.keys(shapes) as Entry[]).flatMap((entry) => {
    const shape = shapes[entry];
    const before = keyed(expected, entry);
    const after = keyed(actual, entry);
    const lines: { readonly line: string; readonly name: string }[] = [];
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const recorded = before.get(key);
      const live = after.get(key);
      const row = (live ?? recorded)!;
      const relation = identify(parentOf("name")(row));
      // Whether the row's relation is gone from every side that has the row.
      const collapsed = (gone: typeof missing) => {
        if (entry === "relations") {
          return row["kind"] === "i" && gone.indexes.has(relation);
        }
        const parent = shape.parent?.(row);
        if (parent === undefined) {
          return false;
        }
        const id = identify(parent);
        return (
          gone.relations.has(id) ||
          gone.indexes.has(id) ||
          (entry === "indexes" && gone.relations.has(identify(parentOf("table")(row))))
        );
      };
      if (
        (recorded === undefined || collapsed(missing)) &&
        (live === undefined || collapsed(unexpected))
      ) {
        continue;
      }
      const kinds = live === undefined ? expectedKinds : actualKinds;
      const name = shape.name(row);
      const object = `${shape.kind(row, (parent) => kinds.get(identify(parent)) ?? "view")} ${name}`;
      if (entry === "owners" && row["kind"] === "type" && oneSidedEnum(row)) {
        continue;
      }
      if (live === undefined && shape.unlisted === undefined) {
        lines.push({ line: `missing ${object}`, name });
      } else if (recorded === undefined && shape.unlisted === undefined) {
        lines.push({ line: `unexpected ${object}`, name });
      } else {
        const changes = attributeChanges(
          shape,
          recorded ?? shape.unlisted!,
          live ?? shape.unlisted!,
        );
        if (changes.length) {
          lines.push({ line: `changed ${object}: ${changes.join("; ")}`, name });
        }
      }
    }
    return lines
      .toSorted((left, right) => compare(left.name, right.name) || compare(left.line, right.line))
      .map(({ line }) => line);
  });
};
