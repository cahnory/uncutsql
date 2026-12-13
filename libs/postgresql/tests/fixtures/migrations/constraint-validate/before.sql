CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (id integer, parent integer, amount integer, tag text);
ALTER TABLE child ADD CONSTRAINT child_amount_check CHECK (amount > 0) NOT VALID;
ALTER TABLE child ADD CONSTRAINT child_parent_fkey FOREIGN KEY (parent) REFERENCES parent (id) NOT VALID;
ALTER TABLE child ADD CONSTRAINT child_tag_not_null NOT NULL tag NOT VALID;
