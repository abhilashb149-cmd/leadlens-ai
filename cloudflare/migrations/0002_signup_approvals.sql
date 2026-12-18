-- 2026-12-18: designation on sign-up, and approve-from-another-device for two-step sign-in.
ALTER TABLE users ADD COLUMN designation TEXT;
CREATE TABLE IF NOT EXISTS login_approvals (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), pending_sid TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  device TEXT, ip TEXT, location TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT, decided_sid TEXT);
CREATE INDEX IF NOT EXISTS ix_login_approvals_user ON login_approvals(user_id, status);
