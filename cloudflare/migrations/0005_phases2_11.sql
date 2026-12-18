-- Phases 2 to 11 (2026-12-18). Additive only: new tables and one new nullable column. Nothing is dropped or rewritten.
CREATE TABLE IF NOT EXISTS saved_views (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, page TEXT NOT NULL,
  filters TEXT, shared INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, archived_at TEXT);
CREATE INDEX IF NOT EXISTS ix_saved_views_user ON saved_views(user_id, page);

CREATE TABLE IF NOT EXISTS allocation_rules (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, method TEXT NOT NULL CHECK (method IN ('round_robin','least_load')),
  match_country TEXT, match_course TEXT, pool TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100,
  active INTEGER NOT NULL DEFAULT 0, last_index INTEGER NOT NULL DEFAULT -1, created_by_id INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT);

CREATE TABLE IF NOT EXISTS coaching_notes (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), author_id INTEGER, focus TEXT,
  note TEXT NOT NULL, follow_up_on TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_coaching_user ON coaching_notes(user_id, created_at);

CREATE TABLE IF NOT EXISTS call_reviews (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES conversations(id), lead_id INTEGER, ism_id INTEGER,
  reviewer_id INTEGER, scores TEXT NOT NULL, overall REAL, notes TEXT, evidence TEXT, created_at TEXT NOT NULL,
  superseded_at TEXT, superseded_by_id INTEGER);
CREATE INDEX IF NOT EXISTS ix_call_reviews_conv ON call_reviews(conversation_id);

CREATE TABLE IF NOT EXISTS automations (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, rule TEXT NOT NULL CHECK (rule IN ('stale_stage','overdue_tasks','high_value_idle')),
  action TEXT NOT NULL CHECK (action IN ('notify_owner','notify_admin','create_task')), params TEXT,
  active INTEGER NOT NULL DEFAULT 0, created_by_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT,
  last_run_at TEXT, last_result TEXT);

ALTER TABLE notifications ADD COLUMN pushed_at TEXT;
