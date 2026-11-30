CREATE DATABASE shop;

CREATE TABLE shop.items (
  sku CHAR(12) NOT NULL,
  title VARCHAR(200),
  UNIQUE INDEX (sku)
);

CREATE UNIQUE INDEX sku_title ON shop.items (sku, title(40));
CREATE INDEX title_prefix ON shop.items (title(10) DESC);
