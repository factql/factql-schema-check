CREATE TABLE refunds (id integer PRIMARY KEY, reason text, refund_amount integer NOT NULL);
COMMENT ON COLUMN refunds.reason IS 'Typed by support.';