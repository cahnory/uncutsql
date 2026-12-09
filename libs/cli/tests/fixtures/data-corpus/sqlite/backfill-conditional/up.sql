BEGIN;
ALTER TABLE orders ADD COLUMN status text;
UPDATE orders SET status = 'cancelled' WHERE cancelled_at IS NOT NULL;
UPDATE orders SET status = 'shipped' WHERE status IS NULL AND shipped_at IS NOT NULL;
UPDATE orders SET status = 'paid' WHERE status IS NULL AND paid_at IS NOT NULL;
UPDATE orders SET status = 'pending' WHERE status IS NULL;
COMMIT;
