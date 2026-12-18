// leadlens-scheduler: a free Cloudflare cron Worker that runs the LeadLens background checks every 15 minutes
// (late first calls, broken promises, follow-up reminders and escalation, active allocation and automation rules).
// It uses the same D1 database and code as the app, and records each run in job_runs. Phone reminders are sent by
// the app itself (it holds the push keys): the scheduler only asks it to, with a random token kept in the database.
import { Db } from "../src/db";
import { runJobs } from "../src/services/jobs";

async function schedulerToken(env: Env): Promise<string> {
  const a = new Uint8Array(32); crypto.getRandomValues(a);
  const fresh = [...a].map(b => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('scheduler_token', ?, ?)").bind(fresh, new Date().toISOString()).run();
  const row = await env.DB.prepare("SELECT value FROM server_keys WHERE name = 'scheduler_token'").first<{ value: string }>();
  return row!.value;
}

export default {
  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      const db = new Db(env.DB);
      db.env = env;
      const res = await runJobs(db, "schedule");
      if (!res.ok) return;
      try { await db.commit(); } catch (e) {
        const d2 = new Db(env.DB);
        await d2.insert("job_runs", { job: "monitors", trigger: "schedule", finished_at: new Date(), status: "failed",
          error: `Saving results failed: ${String((e as Error)?.message || e).slice(0, 400)}` });
        await d2.commit();
        return;
      }
      if (!env.APP_URL) return;
      try {
        await fetch(`${env.APP_URL.replace(/\/$/, "")}/api/internal/push-reminders`, { method: "POST",
          headers: { "X-Scheduler-Token": await schedulerToken(env), "Content-Type": "application/json" }, body: "{}" });
      } catch { /* reminders stay in the app's notifications; the next run tries the push again */ }
    })());
  },
  async fetch() { return new Response("LeadLens scheduler. Nothing to see here.", { status: 404 }); },
};
