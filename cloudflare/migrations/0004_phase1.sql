-- Phase 1 data foundation. Additive only: new tables and one new nullable column. Nothing is dropped or rewritten.
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY, job TEXT NOT NULL, trigger TEXT NOT NULL, actor_id INTEGER REFERENCES users(id),
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL DEFAULT 'running', result TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS ix_job_runs_started ON job_runs(started_at);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id), kind TEXT NOT NULL CHECK (kind IN ('committed','received','refund')),
  amount REAL NOT NULL CHECK (amount > 0), currency TEXT NOT NULL DEFAULT 'INR', due_date TEXT, paid_at TEXT, method TEXT, reference TEXT,
  instalment_no INTEGER, note TEXT, created_by_id INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
  voided_at TEXT, voided_by_id INTEGER REFERENCES users(id), void_reason TEXT);
CREATE INDEX IF NOT EXISTS ix_payments_lead ON payments(lead_id);
CREATE TABLE IF NOT EXISTS lead_aliases (
  id INTEGER PRIMARY KEY, sf_lead_id TEXT NOT NULL UNIQUE, lead_id INTEGER NOT NULL REFERENCES leads(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lead_merges (
  id INTEGER PRIMARY KEY, kept_lead_id INTEGER NOT NULL, merged_lead_id INTEGER, merged_sf_lead_id TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('merged','kept_both')), snapshot TEXT, moved TEXT, actor_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL, note TEXT, undone_at TEXT, undone_by_id INTEGER REFERENCES users(id));
CREATE INDEX IF NOT EXISTS ix_lead_merges_kept ON lead_merges(kept_lead_id);
ALTER TABLE course_catalog ADD COLUMN aliases TEXT;
