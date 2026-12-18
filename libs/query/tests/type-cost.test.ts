// What the types cost the editor, in TypeScript's type instantiations: the library alone, and each
// of a few definitions as an application writes them. A change that makes one of them cost more
// than its budget fails here, where it can be weighed, instead of slowing every editor silently.
// Budgets are about 25% above what was measured (2026-12-16, TypeScript 5.9); lower them when a
// change makes the types cheaper.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const here = fileURLToPath(new URL(".", import.meta.url));

/**
 * Nodes nested `depth` levels under a user, through posts and their authors in turn: users, posts,
 * author, posts, ..., comments.
 */
const chain = (depth: number): string =>
  depth === 0
    ? `{ from: "comments", select: { m: "message" } }`
    : depth % 2 === 1
      ? `{ from: "posts", select: { id: "id", c: ${chain(depth - 1)} } }`
      : `{ from: "author", select: { e: "email", p: ${chain(depth - 1)} } }`;

const definitions = {
  // Aliases that each read every one before them: the cycle guard walks each alias once, not once
  // per path (it was exponential: 305k instantiations for these twelve).
  aliases: `db.query({
    p: {
      from: "posts",
      select: {
        a1: "likes",
        a2: { add: ["$a1", 1] },
        a3: { add: ["$a1", "$a2", 1] },
        a4: { add: ["$a1", "$a2", "$a3", 1] },
        a5: { add: ["$a1", "$a2", "$a3", "$a4", 1] },
        a6: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", 1] },
        a7: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", 1] },
        a8: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", "$a7", 1] },
        a9: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", "$a7", "$a8", 1] },
        a10: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", "$a7", "$a8", "$a9", 1] },
        a11: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", "$a7", "$a8", "$a9", "$a10", 1] },
        a12: { add: ["$a1", "$a2", "$a3", "$a4", "$a5", "$a6", "$a7", "$a8", "$a9", "$a10", "$a11", 1] },
      },
    },
  });`,
  // A create with nested rows and a select.
  create: `db.mutation({
    create: "posts",
    values: {
      content: { param: "content" },
      user_id: { param: "authorId" },
      comments: { create: [{ message: { param: "firstComment" }, user_id: "../user_id" }] },
    },
    select: { id: "id", slug: "slug" },
  });`,
  // A create from the rows of a source, read back by their key.
  createFrom: `db.mutation({
    create: "posts",
    from: {
      from: "/comments",
      select: { author: "user_id", text: "message" },
      where: { gt: ["id", { param: "after" }] },
    },
    select: { author: "author/first_name", id: "id" },
    values: { content: "text", user_id: "author" },
  });`,
  derived: `db.query({
  byUser: {
    from: {
      from: "comments",
      groupBy: ["user_id", "post_id"],
      having: { gte: [{ count: "." }, { param: "minComments" }] },
      select: { comments: { count: "." }, user: "user_id" },
    },
    groupBy: ["user"],
    orderBy: [{ asc: "user" }],
    select: { mean: { avg: "comments" }, user: "user" },
  },
  posts: {
    from: "posts",
    orderBy: [{ asc: "id" }],
    select: {
      latest: {
        from: {
          from: "/comments",
          limit: { param: "take" },
          orderBy: [{ desc: "id" }],
          select: { author: "author/nickname", id: "id" },
          where: { eq: ["post_id", "../id"] },
        },
        orderBy: [{ asc: "id" }],
        select: { author: "author" },
      },
    },
  },
  });`,
  // What derived rows keep: a relation read from one, a key lookup, a key paged under its new name.
  derivedRelations: `db.query({
  post: {
    from: { from: "posts", select: { id: "id", likes: "likes", u: "user_id" } },
    select: { likes: "likes", name: "author/first_name" },
    where: { eq: ["id", { param: "id" }] },
  },
  posts: {
    from: { from: { from: "posts", select: { postId: "id", u: "user_id" } }, select: { p: "postId", v: "u" } },
    offset: { param: "skip" },
    orderBy: [{ asc: "p" }],
    select: { comments: { count: "comments" }, name: "author/first_name", p: "p" },
  },
  });`,
  // The README's first query: nodes, a relation, an alias, params, a root aggregate.
  feed: `db.query({
    postList: {
      from: "posts",
      select: {
        author: { from: "author", select: { name: "first_name" } },
        body: "content",
        comments: { from: "comments", select: { body: "message" }, where: { eq: ["user_id", "../user_id"] } },
        nbShown: { count: "$comments" },
      },
      where: { gt: ["likes", { param: "minLikes" }] },
      orderBy: [{ desc: "$nbShown" }, { asc: "id" }],
      limit: 20,
      offset: { param: "skip" },
    },
    nbPosts: { count: "posts" },
  });`,
  // Fragments written apart, checked with `satisfies`, then used: the fragment types build their
  // unions of operands once per table, then each expression costs little.
  fragments: `const fields = {
    id: "id",
    name: "first_name",
    n: { count: "posts" },
    likes: { sum: "posts/likes" },
    posts: {
      from: "posts",
      select: { id: "id", a: "author/email", c: { from: "comments", select: { m: "message" } } },
      where: { gt: ["likes", { param: "min" }] },
    },
  } as const satisfies SelectOf<typeof db, "users">;
  const values = {
    content: { param: "content" },
    user_id: { param: "authorId" },
    comments: { create: [{ message: { param: "first" }, user_id: "../user_id" }] },
  } as const satisfies ValuesOf<typeof db, "posts">;
  db.query({ u: { from: "users", select: fields } });
  db.mutation({ create: "posts", values });`,
  // A grouped node.
  grouped: `db.query({
    byAuthor: {
      from: "posts",
      groupBy: ["user_id", "author/first_name"],
      having: { gt: [{ count: "." }, 1] },
      orderBy: [{ desc: { sum: "likes" } }],
      select: { author: "author/first_name", posts: { count: "." }, likes: { sum: "likes" } },
    },
  });`,
  // Seventeen nodes, each under the one before: the params are collected level by level in a
  // loop that does not nest TypeScript's instantiations (nested, they failed as "excessively deep"
  // past fifteen nodes).
  nested: `db.query({ u: { from: "users", select: { p: ${chain(15)} } } });`,
  nestedCreateFrom: `db.mutation({
    set: {
      comments: {
        create: {
          from: { from: "/users", where: { in: ["id", { param: "userIds" }] } },
          values: { message: { param: "message" }, user_id: "id" },
        },
      },
    },
    update: "posts",
    where: { eq: ["id", { param: "post" }] },
  });`,
  // The params fragments take, without a definition that reads them.
  paramsOfFragments: `const fields = {
    id: "id",
    posts: { from: "posts", limit: { param: "n" }, select: { id: "id" } },
  } as const satisfies SelectOf<typeof db, "users">;
  const where = { gt: ["likes", { param: "min" }] } as const satisfies WhereOf<typeof db, "posts">;
  const values = {
    content: { param: "content" },
    user_id: { param: "authorId" },
  } as const satisfies ValuesOf<typeof db, "posts">;
  export const p: [
    ParamsOfSelect<typeof db, "users", typeof fields>,
    ParamsOfWhere<typeof db, "posts", typeof where>,
    ParamsOfValues<typeof db, "posts", typeof values>,
  ] = null!;`,
  // The row a fragment gives, without a definition that reads it.
  rowOfSelect: `const fields = {
    id: "id",
    name: "first_name",
    n: { count: "posts" },
    posts: {
      from: "posts",
      select: { id: "id", a: "author/email", c: { from: "comments", select: { m: "message" } } },
    },
  } as const satisfies SelectOf<typeof db, "users">;
  export const row: RowOfSelect<typeof db, "users", typeof fields> = null!;`,
  // A row of a table, with all its columns.
  rowOfTable: `export const row: RowOfTable<typeof db, "posts"> = null!;`,
  // An update by key, with a select.
  update: `db.mutation({
    update: "posts",
    set: { likes: { add: ["likes", 1] } },
    where: { eq: ["id", { param: "postId" }] },
    select: { likes: "likes" },
  });`,
} as const;

const budgets: Readonly<Record<keyof typeof definitions | "library", number>> = {
  aliases: 54_000,
  create: 4_800,
  // 8,053 when added (QDS-04).
  createFrom: 9_930,
  // 22,233 since derived rows keep keys and relations (QDS-03; 15,550 before).
  derived: 24_000,
  derivedRelations: 22_500,
  feed: 14_000,
  fragments: 48_000,
  grouped: 8_000,
  library: 150_000,
  nested: 57_000,
  nestedCreateFrom: 10_200,
  // 19,788 when added.
  paramsOfFragments: 21_800,
  // 18,722 when added.
  rowOfSelect: 20_500,
  // 55 when added: read from the columns, not through a definition.
  rowOfTable: 100,
  update: 5_800,
};

test("the types stay within their cost", () => {
  const directory = mkdtempSync(join(tmpdir(), "graph-type-cost-"));
  try {
    const config = ts.getParsedCommandLineOfConfigFile(
      join(here, "../tsconfig.json"),
      {},
      { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
    );
    assert.ok(config);
    const head = [
      `import { database } from ${JSON.stringify(join(here, "../src/index.ts"))};`,
      `import type { ParamsOfSelect, ParamsOfValues, ParamsOfWhere, RowOfSelect, RowOfTable, SelectOf, ValuesOf, WhereOf } from ${JSON.stringify(join(here, "../src/index.ts"))};`,
      `import { schema } from ${JSON.stringify(join(here, "generated/schema.ts"))};`,
      "const db = database(schema);",
    ];
    let files = 0;
    // Each program reuses the library's files the one before parsed: only its checker is new.
    let previous: ts.Program | undefined;
    const cost = (body: string) => {
      files += 1;
      const file = join(directory, `definition-${files}.mts`);
      writeFileSync(file, [...head, body].join("\n"));
      const program = ts.createProgram({
        ...(previous === undefined ? {} : { oldProgram: previous }),
        options: { ...config.options, noEmit: true },
        rootNames: [file],
      });
      previous = program;
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((diagnostic) => diagnostic.file?.fileName === file);
      assert.deepEqual(
        diagnostics.map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
        ),
        [],
      );
      const checker = program.getTypeChecker() as ts.TypeChecker & {
        getInstantiationCount: () => number;
      };
      return checker.getInstantiationCount();
    };
    const library = cost("");
    const costs: Record<string, number> = { library };
    for (const [name, body] of Object.entries(definitions)) {
      costs[name] = cost(body) - library;
    }
    const over = Object.entries(costs)
      .filter(([name, value]) => value > budgets[name as keyof typeof budgets])
      .map(([name, value]) => `${name}: ${value} > ${budgets[name as keyof typeof budgets]}`);
    assert.deepEqual(over, [], JSON.stringify(costs));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
