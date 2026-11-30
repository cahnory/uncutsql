-- Triggers on tables and views: timing, events, columns, WHEN and several actions.
CREATE TABLE items (id INTEGER PRIMARY KEY, quantity INTEGER NOT NULL DEFAULT 0);
CREATE TABLE item_log (item_id INTEGER, change INTEGER, noted_at TEXT);
CREATE VIEW stock AS SELECT id, quantity FROM items;

CREATE TRIGGER items_insert AFTER INSERT ON items BEGIN
  INSERT INTO item_log VALUES (NEW.id, NEW.quantity, datetime('now'));
END;
CREATE TRIGGER items_grow AFTER UPDATE OF quantity ON items FOR EACH ROW WHEN NEW.quantity > OLD.quantity BEGIN
  INSERT INTO item_log VALUES (NEW.id, NEW.quantity - OLD.quantity, NULL);
  UPDATE item_log SET noted_at = datetime('now') WHERE noted_at IS NULL;
END;
CREATE TRIGGER items_guard BEFORE DELETE ON items BEGIN
  SELECT RAISE(ABORT, 'items are kept') WHERE OLD.quantity > 0;
END;
CREATE TRIGGER stock_delete INSTEAD OF DELETE ON stock BEGIN
  DELETE FROM items WHERE id = OLD.id;
END;
