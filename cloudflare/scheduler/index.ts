// leadlens-scheduler: a free Cloudflare cron Worker that runs the LeadLens monitors every 15 minutes
// (late first calls and broken promises). It uses the same D1 database and code as the app, and records each run in job_runs.
import { Db } from "../src/db";
import { runJobs } from "../src/services/jobs";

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
      }
    })());
  },
  async fetch() { return new Response("LeadLens scheduler. Nothing to see here.", { status: 404 }); },
};
