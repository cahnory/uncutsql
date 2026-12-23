// The access-list rules of `model/access-lists.ts` (ADR 0074 Decision 5.3, planner decision E8),
// with the lists no replayed statement can build: grants by a role that is not the owner.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accessPrivileges,
  defaultAccess,
  grantAccess,
  isDefaultAccess,
  replaceAccessRole,
  revokeAccess,
} from "../src/model/access-lists.ts";
import type { AccessItem, AccessRefusal } from "../src/model/access-lists.ts";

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

test("a grant adds items and grant options, and removes no option", () => {
  const change = { grantees: ["a"], grantor: "o", privileges: ["CREATE"] };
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
