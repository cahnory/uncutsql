CREATE TABLE orders (
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  price DECIMAL(10, 2) CHECK (price >= 0) CHECK (price < 1000000),
  status VARCHAR CHECK (status IN ('new', 'paid') OR status IS NULL),
  total DECIMAL(20, 2) AS (quantity * price),
  label VARCHAR GENERATED ALWAYS AS (upper(status)),
  discounted DECIMAL(20, 2) GENERATED ALWAYS AS (quantity * price * 0.9) VIRTUAL,
  CHECK (quantity < 1000 AND price BETWEEN 0 AND 999999),
  CHECK (status NOT LIKE '%x%')
);
