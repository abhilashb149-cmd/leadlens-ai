-- Phones that receive sign-in approval notifications (Web Push), and the server's VAPID key (stored encrypted).
ALTER TABLE login_approvals ADD COLUMN push_token_hash TEXT;
CREATE TABLE IF NOT EXISTS push_devices (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
  label TEXT, created_at TEXT NOT NULL, last_used_at TEXT, failures INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_push_devices_user ON push_devices(user_id);
CREATE TABLE IF NOT EXISTS server_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL);
