-- Self-written fixture: the model holds no `NOT NULL` constraint name, so the replay differs.
CREATE TABLE public.t (id integer CONSTRAINT t_id_required NOT NULL);
