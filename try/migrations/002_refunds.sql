ALTER TABLE orders RENAME COLUMN net_amount TO amount;
ALTER TABLE orders ADD COLUMN total numeric(10, 2);
ALTER TABLE orders ADD COLUMN status smallint NOT NULL DEFAULT 1;

CREATE TABLE refunds (
  id            integer PRIMARY KEY,
  order_id      integer NOT NULL,
  refund_amount integer NOT NULL
);
