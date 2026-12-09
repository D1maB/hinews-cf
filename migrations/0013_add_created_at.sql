-- Record when the item was inserted into the database.
ALTER TABLE items ADD COLUMN created_at TEXT;
UPDATE items SET created_at = COALESCE(first_seen_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE created_at IS NULL;
