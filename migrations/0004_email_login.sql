CREATE TABLE email_login (
  state TEXT PRIMARY KEY,
  browser_proof TEXT NOT NULL,
  verifier TEXT NOT NULL,
  destination TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX email_login_expiry ON email_login (expires_at);
