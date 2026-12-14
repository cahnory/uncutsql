CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (id integer, parent integer, amount integer);
ALTER TABLE child ADD CONSTRAINT child_parent_fkey FOREIGN KEY (parent) REFERENCES parent (id) ON DELETE CASCADE NOT ENFORCED;
ALTER TABLE child ADD CONSTRAINT child_amount_check CHECK (amount > 0) NOT ENFORCED;
