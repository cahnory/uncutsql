-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 2 AS ok FROM labels;
SELECT COUNT(*) = 1 AS ok FROM child JOIN owner ON owner.id = child.parent_id;
SELECT COUNT(*) = 1 AS ok FROM memo WHERE body = 'kept';
