CREATE TABLE ranges (
  lo INT NOT NULL CHECK (lo >= 0),
  hi INT NOT NULL CONSTRAINT hi_positive CHECK (hi > 0),
  kind VARCHAR(10) CHECK (kind IN ('a', 'b')),
  CONSTRAINT lo_below_hi CHECK (lo <= hi),
  CHECK (kind IS NOT NULL OR lo = 0)
);
