CREATE TABLE kept (id INT PRIMARY KEY, label VARCHAR(20));
CREATE VIEW kept_labels AS SELECT label FROM kept;
CREATE VIEW replaced AS SELECT id, label FROM kept;
