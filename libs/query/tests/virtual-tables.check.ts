// Compile-only: what a query over a virtual table reads, and what nothing writes.
import { database } from "../src/index.ts";
import type { ResultOf, RowOfTable, SetOf, ValuesOf } from "../src/index.ts";
import { schema } from "./generated/virtual.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const equal = <_T extends true>(): void => {};

const db = database(schema);

const ranked = db.query({ docs: { from: "docs", select: { id: "rowid", rank: "rank" } } });
equal<Equal<ResultOf<typeof ranked>, { docs: { id: number; rank: number | null }[] }>>();

type Row = RowOfTable<typeof db, "docs">;
equal<Equal<keyof Row, "body" | "title">>();
// @ts-expect-error A row has no hidden column.
export const row: Row = { body: null, rank: 1, title: null };

// @ts-expect-error No created row writes the hidden rowid.
export const created: ValuesOf<typeof db, "docs"> = { rowid: 1 };
// @ts-expect-error No update writes the rank.
export const updated: SetOf<typeof db, "docs"> = { rank: 1 };
// @ts-expect-error A read-only table has no column to write.
db.mutation({ set: { name: "x" }, update: "stats", where: { eq: ["name", "t"] } });
