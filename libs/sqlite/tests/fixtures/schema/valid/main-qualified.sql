-- Objects qualified with `main`, quoted names and a mix of every object kind.
CREATE TABLE main."order lines" (
  "order" INTEGER NOT NULL,
  [line] INTEGER NOT NULL,
  `sku` TEXT NOT NULL,
  amount NUMERIC(10, 2),
  PRIMARY KEY ("order", line)
);
CREATE INDEX main.order_lines_sku ON "order lines"(sku);
CREATE VIEW main.order_totals AS SELECT "order", sum(amount) AS total FROM "order lines" GROUP BY "order";
CREATE TRIGGER main.order_lines_check BEFORE INSERT ON "order lines" WHEN NEW.amount < 0 BEGIN
  SELECT RAISE(FAIL, 'negative amount');
END;
