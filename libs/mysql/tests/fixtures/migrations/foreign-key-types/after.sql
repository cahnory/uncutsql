-- Both sides of the foreign key are retyped: it is dropped in phase 4 and added in phase 9.
CREATE TABLE p (id BIGINT PRIMARY KEY);
CREATE TABLE c (id INT PRIMARY KEY, p_id BIGINT, FOREIGN KEY (p_id) REFERENCES p (id));
