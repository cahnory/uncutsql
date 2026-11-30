-- Indexes: unique, IF NOT EXISTS, schema-qualified tables, collation, ordering and nulls ordering.
CREATE SCHEMA shop;
CREATE TABLE shop.products (
  id integer PRIMARY KEY,
  sku text NOT NULL,
  name text,
  price numeric(10, 2)
);
CREATE UNIQUE INDEX products_sku ON shop.products (sku);
CREATE INDEX IF NOT EXISTS Products_Name ON shop.products (name COLLATE "C" DESC NULLS LAST, id);
CREATE INDEX products_price ON shop.products (price ASC NULLS FIRST, id DESC);
CREATE TABLE tags (label text, rank integer);
create index "Tags By Label" on tags (label collate "POSIX", rank desc nulls first);
CREATE UNIQUE INDEX tags_rank ON public.tags (rank);
