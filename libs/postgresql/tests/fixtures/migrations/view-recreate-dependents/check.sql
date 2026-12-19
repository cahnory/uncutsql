SELECT 1 / (SELECT count(*) FROM expensive WHERE id = 2)::integer;
