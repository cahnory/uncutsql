import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { checkMutation, runMutation, sqliteExecutor } from "../src/index.ts";
import { catalogSql } from "./catalog.ts";
import { graphOf } from "./fixtures.ts";
const schema = graphOf("sqlite", catalogSql.sqlite);
const conn = new DatabaseSync(":memory:");
conn.exec(catalogSql.sqlite);
conn.exec(
  "INSERT INTO accounts (email, name) VALUES ('ada@x', 'Ada'), ('bob@x', 'Bob'); INSERT INTO articles (account_id, title) VALUES (1, 't1'), (1, 't2')",
);
const ex = sqliteExecutor(conn);
const go = async (d: unknown, p = {}) => {
  const c = checkMutation(schema, d);
  if (c.issues.length) {
    console.log("ISSUES", JSON.stringify(c.issues));
    return;
  }
  const r = await Effect.runPromise(Effect.result(runMutation(ex, c, p)));
  console.log(JSON.stringify(r).slice(0, 300));
};
await go({
  update: "articles",
  where: { eq: ["id", 1] },
  set: {
    author: { connect: { where: { eq: ["email", { value: "bob@x" }] } } },
    title: { concat: ["author/name", { value: "!" }] },
  },
  select: { a: "author/name", t: "title" },
});
await go({
  update: "articles",
  where: true,
  set: { author: { create: { email: { value: "c@x" }, name: { value: "Cy" } } } },
  select: { a: "author/name" },
});
await go({
  update: "articles",
  where: true,
  set: { author: { connect: { where: { eq: ["email", { value: "zz" }] } } } },
});
await go({
  update: "articles",
  where: true,
  set: { account_id: 1, author: { connect: { where: { eq: ["id", 1] } } } },
});
await go({
  update: "articles",
  where: true,
  set: { author: { connect: { where: { eq: ["id", 1] } } } },
});
await go({
  update: "accounts",
  where: true,
  set: { articles: { update: { set: { author: { connect: { where: { eq: ["id", 2] } } } } } } },
});
