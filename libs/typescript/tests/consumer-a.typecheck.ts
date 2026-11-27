import type { Brand } from "@uncutsql/typescript";

export type AccountId = Brand<number, '["column",null,"app.data","billing","accounts","id"]'>;
export type ParentId = AccountId | null;
