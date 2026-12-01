-- INCLUDE: plain columns in written order, on the methods that accept them, before WHERE.
CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer integer NOT NULL,
  total numeric(10, 2),
  "Status" text,
  lo integer,
  hi integer
);
CREATE UNIQUE INDEX orders_customer ON orders USING btree (customer) INCLUDE (total, "Status");
CREATE INDEX orders_total ON public.orders (total DESC) include (customer) WHERE total > 0;
CREATE INDEX orders_span ON orders USING gist (int4range(lo, hi)) INCLUDE (id);
CREATE INDEX orders_status ON orders USING spgist ("Status") INCLUDE (customer, total);
