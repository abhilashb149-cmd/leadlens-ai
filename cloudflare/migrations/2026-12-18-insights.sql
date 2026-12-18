-- 2026-12-18: deal collection amount, monthly ISM targets, and a one-off repair of stage ages.
ALTER TABLE leads ADD COLUMN collected_amount NUMERIC(14, 2);
CREATE TABLE IF NOT EXISTS ism_targets (id INTEGER NOT NULL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), month VARCHAR(7) NOT NULL, closures INTEGER, revenue NUMERIC(14, 2), collection NUMERIC(14, 2), updated_by_id INTEGER REFERENCES users(id), created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, UNIQUE (user_id, month));
-- Leads whose only stage record is the first import had their stage start set to the report's Last Modified
-- time, which every call or edit moves. Start the stage at the last activity instead (or the created date),
-- never later than that report time. Only leads with no later stage change are touched.
UPDATE leads SET stage_changed_at = COALESCE(min(last_activity_at, stage_changed_at), enquiry_date, stage_changed_at)
 WHERE (SELECT count(*) FROM lead_stage_history h WHERE h.lead_id = leads.id) = 1
   AND EXISTS (SELECT 1 FROM lead_stage_history h WHERE h.lead_id = leads.id AND h.reason = 'Initial import');
UPDATE lead_stage_history SET changed_at = (SELECT l.stage_changed_at FROM leads l WHERE l.id = lead_stage_history.lead_id)
 WHERE reason = 'Initial import' AND (SELECT count(*) FROM lead_stage_history h WHERE h.lead_id = lead_stage_history.lead_id) = 1;
