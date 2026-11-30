-- `app.t` and its column `a` inherit the new default; `b` keeps its own charset.
CREATE DATABASE app CHARACTER SET utf8mb4;
CREATE TABLE app.t (id INT PRIMARY KEY, a VARCHAR(10), b CHAR(3) CHARACTER SET ascii);
