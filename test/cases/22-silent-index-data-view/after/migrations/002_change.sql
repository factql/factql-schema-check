CREATE INDEX ON orders (placed_at);
INSERT INTO customers VALUES (1, 'DROP TABLE orders;');
CREATE VIEW v AS SELECT id FROM orders;
GRANT SELECT ON orders TO reader;
-- ALTER TABLE orders DROP COLUMN status;