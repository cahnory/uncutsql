CREATE SCHEMA catalog;

CREATE TABLE catalog.items (
  id INTEGER PRIMARY KEY,
  sku VARCHAR UNIQUE,
  "Name" VARCHAR NOT NULL,
  price DECIMAL(10,2),
  status ENUM('new', 'sold'),
  tags VARCHAR[],
  point STRUCT(x DOUBLE, y DOUBLE),
  attributes MAP(VARCHAR, INTEGER)
);

-- Column terms, a unique index and an index named like its table.
CREATE INDEX items ON catalog.items ("Name");
CREATE UNIQUE INDEX items_sku_status ON catalog.items (sku, status);

-- Expression terms, nested-type columns inside expressions.
CREATE INDEX "Items By Lower Sku" ON catalog.items ((lower(sku)), id);
CREATE UNIQUE INDEX items_price ON catalog.items ((price * 100));
CREATE INDEX items_point_x ON catalog.items ((point.x));
CREATE INDEX items_first_tag ON catalog.items ((tags[1]), (len(tags)));
CREATE INDEX items_attribute ON catalog.items ((attributes['color']));
CREATE INDEX items_case ON catalog.items ((CASE WHEN price > 0 THEN 'paid' ELSE 'free' END));

-- Index names are per schema.
CREATE TABLE items (id INTEGER, code VARCHAR);
CREATE INDEX items ON items (code);
CREATE INDEX items_code ON main.items ((code::INTEGER));
