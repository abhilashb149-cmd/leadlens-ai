// Background checks (late first calls, broken promises, follow-up reminders and escalation, active allocation rules,
// active automation rules). Run by the admin "Run monitors now" button and by the
// leadlens-scheduler Worker on a free cron. Every run is recorded in job_runs, including failures.
import { getConfig } from "../config";
import { Db, now } from "../db";
import { scanTatBreaches } from "./leads";
import { refreshPromiseStatus } from "./followups";
import { applyAllocation, followupAlerts, runAutomations } from "./ops";

export async function runJobs(db: Db, trigger: "manual" | "schedule", actorId: number | null = null) {
  const started = now();
  try {
    const result = { tat_breaches: await scanTatBreaches(db, await getConfig(db)), promises_marked_broken: await refreshPromiseStatus(db),
      ...(await followupAlerts(db)), auto_assigned: (await applyAllocation(db, null, { onlyActive: true })).assigned.length,
      automation_actions: (await runAutomations(db)).actions };
    await db.insert("job_runs", { job: "monitors", trigger, actor_id: actorId, started_at: started, finished_at: now(), status: "ok", result });
    return { ok: true, ...result };
  } catch (e) {
    db.discard();  // nothing half-done is kept; the failure itself is still recorded
    const error = String((e as Error)?.message || e).slice(0, 500);
    try {
      await db.insert("job_runs", { job: "monitors", trigger, actor_id: actorId, started_at: started, finished_at: now(), status: "failed", error });
      await db.commit();
    } catch { /* recording failed too; the caller still sees the error */ }
    return { ok: false, error };
  }
}
