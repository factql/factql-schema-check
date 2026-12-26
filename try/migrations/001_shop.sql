CREATE TABLE customers (
  id    integer PRIMARY KEY,
  email text NOT NULL
);

CREATE TABLE orders (
  id          integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers (id),
  net_amount  numeric(10, 2) NOT NULL,
  currency    char(3) NOT NULL,
  placed_at   timestamptz NOT NULL
);
