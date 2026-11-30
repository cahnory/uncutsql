-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
CREATE DATABASE app CHARACTER SET = latin1 COLLATE = latin1_bin;
CREATE TABLE app.person (id INT NOT NULL, `name` VARCHAR(40) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'anonymous', PRIMARY KEY (id), UNIQUE KEY `name` (`name`)) CHARACTER SET = latin1 COLLATE = latin1_bin;
CREATE TABLE app.`account` (id BIGINT NOT NULL AUTO_INCREMENT, `owner` INT NOT NULL, email VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, parent BIGINT, PRIMARY KEY (id), INDEX `owner` (`owner`), INDEX account_parent (parent), CONSTRAINT account_chk_1 CHECK (email <> ''), CONSTRAINT account_ibfk_1 FOREIGN KEY (`owner`) REFERENCES app.person (id) ON DELETE CASCADE, CONSTRAINT account_parent FOREIGN KEY (parent) REFERENCES app.`account` (id), CONSTRAINT account_chk_2 CHECK (`owner` > 0)) CHARACTER SET = latin1 COLLATE = latin1_bin;
CREATE TABLE ledger (id INT NOT NULL, existing_id INT, amount DECIMAL(8, 2) NOT NULL DEFAULT 0, PRIMARY KEY (id), INDEX existing_id (existing_id), CONSTRAINT ledger_ibfk_1 FOREIGN KEY (existing_id) REFERENCES existing (id), CONSTRAINT positive CHECK (amount >= 0));
CREATE VIEW app.named AS SELECT a.id, p.`name` FROM app.`account` AS a JOIN app.person AS p ON p.id = a.`owner`;
CREATE VIEW app.named_ids AS SELECT id FROM app.named;
CREATE VIEW labels AS SELECT label FROM existing;
