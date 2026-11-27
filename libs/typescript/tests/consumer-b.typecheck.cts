import type { Brand } from "@uncutsql/typescript" with { "resolution-mode": "require" };

export type BillingAccount = Brand<number, '["column",null,"app.data","billing","accounts","id"]'>;
export type ShippingAccount = Brand<
  number,
  '["column",null,"app.data","shipping","accounts","id"]'
>;
