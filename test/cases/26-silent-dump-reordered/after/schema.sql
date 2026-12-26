SET x = 1;
CREATE TABLE customers (
  id integer PRIMARY KEY,
  email text NOT NULL
);
COMMENT ON TABLE customers IS 'One row per customer.';

CREATE TABLE public.orders (
  id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers (id),
  net_amount numeric(10,2) NOT NULL,
  currency char(3) NOT NULL,
  placed_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('A', 'C'))
);
COMMENT ON TABLE orders IS 'One row per order.';
COMMENT ON COLUMN orders.status IS 'A = active, C = cancelled.';
