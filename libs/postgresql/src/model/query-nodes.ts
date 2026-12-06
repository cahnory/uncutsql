// Generic walks over decoded query nodes, shared by the column-use and enum-literal rewrites.

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` with `map` applied to each item or property, and the same object if none changed. */
export const mapChildren = (
  value: unknown,
  map: (item: unknown, key?: string) => unknown,
): unknown => {
  if (Array.isArray(value)) {
    const items = value.map((item) => map(item));
    return items.some((item, at) => item !== value[at]) ? items : value;
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value).map(([key, item]) => [key, map(item, key)] as const);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
};

/** Whether a `FROM` item is or contains a `USING` join. */
export const hasUsing = (item: unknown): boolean =>
  isRecord(item) &&
  item["_tag"] === "Join" &&
  (item["using"] !== undefined || hasUsing(item["left"]) || hasUsing(item["right"]));
