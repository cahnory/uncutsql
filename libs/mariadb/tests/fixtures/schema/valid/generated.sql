-- P11: generated columns without NULL, NOT NULL or PRIMARY KEY; UNIQUE and CHECK are accepted.
CREATE TABLE boxes (
  w INT NOT NULL,
  h INT NOT NULL,
  area INT AS (w * h),
  perimeter INT GENERATED ALWAYS AS (2 * (w + h)) STORED CHECK (perimeter > 0),
  label VARCHAR(40) AS (concat(w, 'x', h)) VIRTUAL UNIQUE KEY
);
