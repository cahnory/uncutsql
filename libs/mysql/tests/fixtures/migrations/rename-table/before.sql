CREATE TABLE parent (id INT PRIMARY KEY, label VARCHAR(20), CHECK (id > 0));
CREATE TABLE child (id INT PRIMARY KEY, parent_id INT, FOREIGN KEY (parent_id) REFERENCES parent (id));
CREATE TABLE note (id INT PRIMARY KEY, body VARCHAR(20));
CREATE VIEW labels AS SELECT label FROM parent;
