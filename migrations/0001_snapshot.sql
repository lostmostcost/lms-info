CREATE TABLE campus_snapshot (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload TEXT NOT NULL CHECK (json_valid(payload))
);
