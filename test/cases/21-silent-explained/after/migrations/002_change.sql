ALTER TABLE orders ADD COLUMN gross_amount numeric(10,2), ADD COLUMN channel_type smallint;
COMMENT ON COLUMN orders.gross_amount IS 'With tax. net_amount is without.';
COMMENT ON COLUMN orders.net_amount IS 'Without tax.';
COMMENT ON COLUMN orders.channel_type IS '1 = web, 2 = shop.';