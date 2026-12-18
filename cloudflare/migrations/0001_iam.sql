-- LeadLens IAM (identity & access) migration. ADDITIVE ONLY: no table or column is dropped and no lead,
-- call or user data is deleted. Existing users keep their passwords (PBKDF2 hashes) and their role.
-- Only effect on people: all current sign-in sessions end (everyone signs in once more), and accounts
-- that manage users must set up an authenticator app at that sign-in.
-- Apply once:  wrangler d1 execute <db> --remote --file=migrations/0001_iam.sql   (after a backup)

ALTER TABLE users ADD COLUMN user_code TEXT;
ALTER TABLE users ADD COLUMN first_name TEXT;
ALTER TABLE users ADD COLUMN last_name TEXT;
ALTER TABLE users ADD COLUMN mobile TEXT;            -- optional, never required
ALTER TABLE users ADD COLUMN country TEXT;           -- optional, never required
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN iam_role TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE users ADD COLUMN extra_permissions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
ALTER TABLE users ADD COLUMN pending_email TEXT;
ALTER TABLE users ADD COLUMN mfa_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until TEXT;
ALTER TABLE users ADD COLUMN account_expires_at TEXT;
ALTER TABLE users ADD COLUMN last_activity_at TEXT;
ALTER TABLE users ADD COLUMN password_changed_at TEXT;
ALTER TABLE users ADD COLUMN deleted_at TEXT;
ALTER TABLE users ADD COLUMN purge_after TEXT;
ALTER TABLE users ADD COLUMN registered_ip TEXT;
ALTER TABLE users ADD COLUMN registered_ua TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;
ALTER TABLE users ADD COLUMN privacy_accepted_at TEXT;
ALTER TABLE users ADD COLUMN prefs TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN has_avatar INTEGER NOT NULL DEFAULT 0;

-- Existing accounts were created by the Admin: treat their email as verified, keep them active.
UPDATE users SET
  user_code = 'LL-' || upper(hex(randomblob(4))),
  email_verified_at = COALESCE(email_verified_at, created_at),
  status = CASE WHEN is_active THEN 'active' ELSE 'deactivated' END,
  iam_role = CASE WHEN role = 'admin' THEN 'super_admin' ELSE 'standard' END,
  first_name = CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, 1, instr(full_name, ' ') - 1) ELSE full_name END,
  last_name = CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, instr(full_name, ' ') + 1) ELSE NULL END
WHERE user_code IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_user_code ON users (user_code);
CREATE INDEX IF NOT EXISTS ix_users_status ON users (status);

CREATE TABLE IF NOT EXISTS roles (
  key TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, permissions TEXT NOT NULL DEFAULT '[]',
  rank INTEGER NOT NULL, is_system INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
INSERT OR IGNORE INTO roles (key, name, description, permissions, rank, is_system, created_at) VALUES
 ('super_admin','Super Admin','Full control. Exactly one account (the LeadLens Admin).','["view","create","edit","delete","approve","export","manage_users","manage_roles","manage_security","manage_settings"]',100,1,datetime('now')),
 ('admin','Admin','Manages users and security; cannot manage roles or settings.','["view","create","edit","delete","approve","export","manage_users","manage_security"]',80,1,datetime('now')),
 ('manager','Manager','Works leads, approves and exports.','["view","create","edit","approve","export"]',60,1,datetime('now')),
 ('moderator','Moderator','Reviews and approves.','["view","edit","approve"]',40,1,datetime('now')),
 ('standard','Standard User','Works their own leads.','["view","create","edit"]',20,1,datetime('now')),
 ('readonly','Read-only User','Can look but not change anything.','["view"]',10,1,datetime('now'));

-- Sessions: add device details. Old sessions (no sid) are ended: everyone signs in again once.
ALTER TABLE sessions ADD COLUMN sid TEXT;
ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'full';
ALTER TABLE sessions ADD COLUMN ip TEXT;
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
ALTER TABLE sessions ADD COLUMN device TEXT;
ALTER TABLE sessions ADD COLUMN location TEXT;
ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;
ALTER TABLE sessions ADD COLUMN reauth_at TEXT;
ALTER TABLE sessions ADD COLUMN trusted_device_id INTEGER;
DELETE FROM sessions;
CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_sid ON sessions (sid);

CREATE TABLE IF NOT EXISTS mfa_authenticators (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL DEFAULT 'totp',
  label TEXT, secret_enc TEXT, credential_id TEXT, public_key TEXT,   -- credential_id/public_key: future WebAuthn passkeys
  confirmed_at TEXT, last_step INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, last_used_at TEXT);
CREATE INDEX IF NOT EXISTS ix_mfa_user ON mfa_authenticators (user_id);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), code_hash TEXT NOT NULL,
  used_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_recovery_user ON recovery_codes (user_id);

CREATE TABLE IF NOT EXISTS trusted_devices (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE,
  device TEXT, ip TEXT, location TEXT, created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT NOT NULL, revoked_at TEXT);
CREATE INDEX IF NOT EXISTS ix_trusted_user ON trusted_devices (user_id);

CREATE TABLE IF NOT EXISTS login_history (
  id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), identifier TEXT, event TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info', ip TEXT, user_agent TEXT, device TEXT, location TEXT,
  new_device INTEGER NOT NULL DEFAULT 0, detail TEXT, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_login_history_user ON login_history (user_id, at);
CREATE INDEX IF NOT EXISTS ix_login_history_at ON login_history (at);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, new_email TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, ip TEXT);
CREATE INDEX IF NOT EXISTS ix_auth_tokens_user ON auth_tokens (user_id, purpose);

CREATE TABLE IF NOT EXISTS status_history (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), old_status TEXT, new_status TEXT NOT NULL,
  reason TEXT, actor_id INTEGER REFERENCES users(id), at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_status_history_user ON status_history (user_id);

CREATE TABLE IF NOT EXISTS admin_notes (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), author_id INTEGER NOT NULL REFERENCES users(id),
  note TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_admin_notes_user ON admin_notes (user_id);

CREATE TABLE IF NOT EXISTS deletion_requests (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), requested_by_id INTEGER REFERENCES users(id),
  reason TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
  decided_by_id INTEGER REFERENCES users(id), decided_at TEXT, purge_after TEXT);
CREATE INDEX IF NOT EXISTS ix_deletion_status ON deletion_requests (status);

-- Only used while no email provider is configured: messages wait here for the Super Admin to forward.
CREATE TABLE IF NOT EXISTS email_outbox (
  id INTEGER PRIMARY KEY, to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, purpose TEXT,
  created_at TEXT NOT NULL, sent_at TEXT, provider_status TEXT);

CREATE TABLE IF NOT EXISTS user_avatars (user_id INTEGER PRIMARY KEY REFERENCES users(id), mime TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL);

-- Audit log: who was affected, outcome, reason, device and an HMAC signature per row (tamper evidence).
ALTER TABLE audit_logs ADD COLUMN target_user_id INTEGER;
ALTER TABLE audit_logs ADD COLUMN status TEXT NOT NULL DEFAULT 'success';
ALTER TABLE audit_logs ADD COLUMN reason TEXT;
ALTER TABLE audit_logs ADD COLUMN user_agent TEXT;
ALTER TABLE audit_logs ADD COLUMN sig TEXT;
CREATE INDEX IF NOT EXISTS ix_audit_logs_target ON audit_logs (target_user_id);
-- Append-only at the database level: no one (not even the Super Admin, not the API) can edit or delete rows.
CREATE TRIGGER IF NOT EXISTS audit_logs_no_update BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
