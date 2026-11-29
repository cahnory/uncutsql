-- Generated columns: STORED, VIRTUAL, and no keyword (VIRTUAL in PostgreSQL 18).
CREATE TABLE measures (
  width integer NOT NULL,
  height integer NOT NULL,
  area integer GENERATED ALWAYS AS (width * height) STORED,
  perimeter integer GENERATED ALWAYS AS (2 * (width + height)) VIRTUAL,
  half integer GENERATED ALWAYS AS (width / 2)
);
