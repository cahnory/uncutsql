INSERT INTO film (id, category, rate) VALUES (1, 'a', 0.5), (2, 'a', 2), (3, 'b', NULL);
REFRESH MATERIALIZED VIEW by_category;
