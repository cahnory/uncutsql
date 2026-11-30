CREATE TABLE boxes (
  w INT NOT NULL,
  h INT NOT NULL,
  area INT AS (w * h),
  perimeter INT GENERATED ALWAYS AS (2 * (w + h)) STORED NOT NULL,
  label VARCHAR(40) AS (concat(w, 'x', h)) VIRTUAL UNIQUE KEY
);
