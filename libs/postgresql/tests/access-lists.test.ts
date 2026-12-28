// The access-list rules of `model/access-lists.ts` (ADR 0074 Decision 5.3, planner decision E8),
// with the lists no replayed statement can build: grants by a role that is not the owner.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accessPrivileges,
  defaultAccess,
  grantAccess,
  initialList,
  isDefaultAccess,
  objectDefaultAccess,
  publicSchemaInitialList,
  replaceAccessRole,
  revokeAccess,
} from "../src/model/access-lists.ts";
import type { AccessItem, AccessKind, AccessRefusal } from "../src/model/access-lists.ts";
import { initialPrivilegesRows } from "../src/model/builtin-catalog-data.ts";
import { builtinInitialAccess } from "../src/model/builtin-catalog.ts";
import {
  extensionByName,
  extensionCatalog,
  extensionInitialAccess,
  extensionRelation,
} from "../src/model/extensions/catalog.ts";

/** An item as `grantee=PRIVILEGE[*]/grantor`. */
const item = (text: string): AccessItem => {
  const [, grantee, privilege, star, grantor] = /^(\w+)=([A-Z ]+)(\*?)\/(\w+)$/.exec(text)!;
  return { grantable: star === "*", grantee: grantee!, grantor: grantor!, privilege: privilege! };
};
const shown = (items: readonly AccessItem[] | AccessRefusal) =>
  "code" in items
    ? items.message
    : items.map(
        ({ grantable, grantee, grantor, privilege }) =>
          `${grantee}=${privilege}${grantable ? "*" : ""}/${grantor}`,
      );

const revoke = (
  items: readonly AccessItem[],
  grantee: string,
  { cascade = false, grantor = "o", optionOnly = false } = {},
) =>
  revokeAccess(items, {
    cascade,
    grantees: [grantee],
    grantor,
    optionOnly,
    owner: "o",
    privileges: ["CREATE"],
  });

test("the privileges and defaults of each kind", () => {
  assert.deepEqual(accessPrivileges("DATABASE", "ALL"), ["CREATE", "TEMPORARY", "CONNECT"]);
  assert.deepEqual(accessPrivileges("PARAMETER", "ALL"), ["SET", "ALTER SYSTEM"]);
  assert.deepEqual(accessPrivileges("TABLESPACE", [{ name: "USAGE" }]), {
    code: "IncompatibleChange",
    message: "invalid privilege type USAGE for tablespace",
  });
  assert.deepEqual(shown(defaultAccess("DATABASE", "o")!), [
    "o=CONNECT/o",
    "o=CREATE/o",
    "o=TEMPORARY/o",
    "public=CONNECT/o",
    "public=TEMPORARY/o",
  ]);
  assert.deepEqual(shown(defaultAccess("TABLESPACE", "o")!), ["o=CREATE/o"]);
  assert.equal(defaultAccess("PARAMETER", "o"), undefined);
  assert.ok(isDefaultAccess("TABLESPACE", "o", [item("o=CREATE/o")]));
  assert.ok(!isDefaultAccess("TABLESPACE", "o", [item("o=CREATE*/o")]));
});

const letters: Readonly<Record<string, string>> = {
  a: "INSERT",
  c: "CONNECT",
  C: "CREATE",
  d: "DELETE",
  D: "TRUNCATE",
  m: "MAINTAIN",
  r: "SELECT",
  t: "TRIGGER",
  T: "TEMPORARY",
  U: "USAGE",
  w: "UPDATE",
  x: "REFERENCES",
  X: "EXECUTE",
};

/** The items of an `aclitem[]` as ADR 0074 native check 1 writes it, the grantor `o`. */
const acl = (text: string): readonly string[] =>
  text === ""
    ? []
    : text.split(",").flatMap((part) => {
        const [grantee, codes] = part.replace(/\/o$/, "").split("=") as [string, string];
        return [...codes].map((code) => `${grantee || "public"}=${letters[code]}/o`);
      });

const sortedShown = (items: readonly AccessItem[]) => [shown(items)].flat().toSorted();

test("the privilege words and default list of every kind of a database object", () => {
  // Kind, privilege words as the owner's letters, default list.
  const rows: readonly (readonly [AccessKind, string, string])[] = [
    ["TABLE", "arwdDxtm", "o=arwdDxtm/o"],
    ["COLUMN", "arwx", ""],
    ["SEQUENCE", "rwU", "o=rwU/o"],
    ["FUNCTION", "X", "=X/o,o=X/o"],
    ["LANGUAGE", "U", "=U/o,o=U/o"],
    ["TYPE", "U", "=U/o,o=U/o"],
    ["SCHEMA", "UC", "o=UC/o"],
    ["FOREIGN DATA WRAPPER", "U", "o=U/o"],
    ["FOREIGN SERVER", "U", "o=U/o"],
  ];
  for (const [kind, words, list] of rows) {
    assert.deepEqual(
      accessPrivileges(kind, "ALL"),
      [...words].map((code) => letters[code]),
      kind,
    );
    assert.deepEqual(sortedShown(defaultAccess(kind, "o")!), acl(list).toSorted(), kind);
  }
  assert.ok(isDefaultAccess("COLUMN", "o", []));
});

test("the default of a resolved object is its initial list, with the owner put in", () => {
  assert.deepEqual(
    sortedShown(objectDefaultAccess("SCHEMA", "pg_database_owner", publicSchemaInitialList)!),
    [
      "pg_database_owner=CREATE/pg_database_owner",
      "pg_database_owner=USAGE/pg_database_owner",
      "public=USAGE/pg_database_owner",
    ],
  );
  const reload = builtinInitialAccess("FUNCTION", "pg_reload_conf");
  assert.deepEqual(shown(objectDefaultAccess("FUNCTION", "o", reload)!), ["o=EXECUTE/o"]);
  assert.equal(builtinInitialAccess("FUNCTION", "lower", ["text"]), undefined);
  assert.deepEqual(
    shown(objectDefaultAccess("FUNCTION", "o")!),
    shown(defaultAccess("FUNCTION", "o")!),
  );
  assert.deepEqual(initialList(["a=USAGE*"]), [
    { grantable: true, grantee: "a", grantor: "", privilege: "USAGE" },
  ]);
  const view = extensionRelation("pg_stat_statements_info")!;
  assert.equal(view.extension.name, "pg_stat_statements");
  assert.deepEqual(view.value.columns, ["dealloc", "stats_reset"]);
  assert.ok(
    shown(
      objectDefaultAccess(
        "TABLE",
        "o",
        extensionInitialAccess(view.extension, "TABLE", view.value.name),
      )!,
    ).includes("public=SELECT/o"),
  );
  const relpages = extensionInitialAccess(
    extensionByName("pgstattuple")!,
    "FUNCTION",
    "pg_relpages",
    ["text"],
  );
  assert.deepEqual(shown(objectDefaultAccess("FUNCTION", "o", relpages)!), [
    "o=EXECUTE/o",
    "pg_stat_scan_tables=EXECUTE/o",
  ]);
});

test("the initial lists name no role of the server that generated them", () => {
  const grantees = [
    ...initialPrivilegesRows.flatMap((row) => row.split("\t")[3]!.split(" ")),
    ...extensionCatalog.flatMap((entry) =>
      entry.initialAccess.flatMap((found) => found.items.map((item) => `${item.grantee}=`)),
    ),
  ].map((text) => text.split("=")[0]!);
  assert.deepEqual(
    grantees.filter((grantee) => !["", "public"].includes(grantee) && !grantee.startsWith("pg_")),
    [],
  );
});

test("a grant adds items and grant options, and removes no option", () => {
  const change = { grantees: ["a"], grantor: "o", owner: "o", privileges: ["CREATE"] };
  const granted = grantAccess([], { ...change, grantOption: true }) as AccessItem[];
  assert.deepEqual(shown(grantAccess(granted, { ...change, grantOption: false })), ["a=CREATE*/o"]);
  assert.equal(
    shown(grantAccess([], { ...change, grantees: ["a", "public"], grantOption: true })),
    "grant options can only be granted to roles",
  );
});

const chain = ["a=CREATE*/o", "b=CREATE*/a", "c=CREATE/b"].map(item);

test("revoking an option others depend on needs CASCADE, which follows the chain", () => {
  assert.equal(shown(revoke(chain, "a")), "dependent privileges exist");
  assert.equal(shown(revoke(chain, "a", { optionOnly: true })), "dependent privileges exist");
  assert.deepEqual(shown(revoke(chain, "a", { cascade: true })), []);
  assert.deepEqual(shown(revoke(chain, "a", { cascade: true, optionOnly: true })), ["a=CREATE/o"]);
  // Another grantor's revoke, and one that matches no item, change nothing.
  assert.deepEqual(shown(revoke(chain, "a", { grantor: "b" })), shown(chain));
});

test("a grantee that keeps the option from another grantor keeps what it granted", () => {
  const items = [...chain, item("a=CREATE*/d")];
  assert.deepEqual(shown(revoke(items, "a")), ["a=CREATE*/d", "b=CREATE*/a", "c=CREATE/b"]);
});

test("the owner never loses the right to grant", () => {
  const items = ["o=CREATE*/x", "a=CREATE/o"].map(item);
  assert.deepEqual(shown(revoke(items, "o", { grantor: "x" })), ["a=CREATE/o"]);
});

test("an owner change merges the items of the old and new owner (aclnewowner)", () => {
  const items = [
    "a=CREATE/a",
    "a=CONNECT/a",
    "c=CONNECT*/a",
    "public=TEMPORARY/a",
    "c=CREATE/a",
  ].map(item);
  assert.deepEqual(shown(replaceAccessRole(items, "a", "c")), [
    "c=CONNECT*/c",
    "c=CREATE/c",
    "public=TEMPORARY/c",
  ]);
});
