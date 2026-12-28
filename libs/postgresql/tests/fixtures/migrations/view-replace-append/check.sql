SELECT 1 / (SELECT count(*) FROM expensive WHERE id = 2)::integer;
SELECT 1 / (SELECT count(*) FROM priced WHERE name = 'pen')::integer;
