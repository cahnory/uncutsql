-- Rows 22 and 23: unnamed and column-level checks, which MariaDB names after the column or
-- CONSTRAINT_<n>, beside named table checks.
CREATE TABLE ranges (
  lo INT NOT NULL CHECK (lo >= 0),
  hi INT NOT NULL CHECK (hi > 0),
  kind VARCHAR(10) CHECK (kind IN ('a', 'b')),
  CONSTRAINT lo_below_hi CHECK (lo <= hi),
  CHECK (kind IS NOT NULL OR lo = 0),
  CHECK (hi < 1000)
);
CREATE TABLE windows (
  opens TIME NOT NULL,
  closes TIME NOT NULL CHECK (closes > '00:00:00'),
  CHECK (opens < closes),
  CONSTRAINT CHECK (opens >= '06:00:00')
);
