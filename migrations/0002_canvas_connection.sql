CREATE TABLE canvas_connection (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  sealed_tokens TEXT NOT NULL,
  generation TEXT NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0
);
