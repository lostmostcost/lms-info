CREATE TABLE lms_connection (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  sealed_school TEXT,
  school_rejected INTEGER NOT NULL DEFAULT 0,
  sealed_canvas_token TEXT,
  sealed_session TEXT,
  session_expires INTEGER NOT NULL DEFAULT 0,
  generation TEXT NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  retry_after INTEGER NOT NULL DEFAULT 0
);
