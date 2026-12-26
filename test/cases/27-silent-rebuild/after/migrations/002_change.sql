CREATE TABLE orders_new (id integer PRIMARY KEY, customer_id integer NOT NULL REFERENCES customers (id), placed_at timestamptz NOT NULL, net_amount numeric(10,2) NOT NULL, currency char(3) NOT NULL, status text NOT NULL);
COMMENT ON TABLE orders_new IS 'One row per order.';
COMMENT ON COLUMN orders_new.status IS 'A = active, C = cancelled.';
INSERT INTO orders_new SELECT * FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;