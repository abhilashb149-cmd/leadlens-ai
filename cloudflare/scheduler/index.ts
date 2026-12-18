// leadlens-scheduler: a free Cloudflare cron Worker that keeps time for LeadLens. Every 15 minutes it asks the app to run
// its background checks (late first calls, broken promises, follow-up reminders and escalation, active allocation and
// automation rules), then to send due phone reminders. The checks run in the app, so they always use the app's current
// code; the app records each run in job_runs. The two calls carry a random token kept in the database.

async function schedulerToken(env: Env): Promise<string> {
  const a = new Uint8Array(32); crypto.getRandomValues(a);
  const fresh = [...a].map(b => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('scheduler_token', ?, ?)").bind(fresh, new Date().toISOString()).run();
  const row = await env.DB.prepare("SELECT value FROM server_keys WHERE name = 'scheduler_token'").first<{ value: string }>();
  return row!.value;
}

async function failed(env: Env, error: string) {
  const t = new Date().toISOString();
  await env.DB.prepare("INSERT INTO job_runs (job, trigger, started_at, finished_at, status, error) VALUES ('monitors', 'schedule', ?, ?, 'failed', ?)")
    .bind(t, t, error.slice(0, 500)).run();
}

export default {
  async scheduled(_ev: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      if (!env.APP_URL) { await failed(env, "APP_URL is not set on the scheduler"); return; }
      const base = env.APP_URL.replace(/\/$/, "");
      const headers = { "X-Scheduler-Token": await schedulerToken(env), "Content-Type": "application/json", "X-LeadLens": "1" };
      try {
        const r = await fetch(`${base}/api/internal/run-jobs`, { method: "POST", headers, body: "{}" });
        if (!r.ok) await failed(env, `The app did not run the checks: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
      } catch (e) { await failed(env, `The app could not be reached: ${String((e as Error)?.message || e)}`); return; }
      try { await fetch(`${base}/api/internal/push-reminders`, { method: "POST", headers, body: "{}" }); }
      catch { /* reminders stay in the app's notifications; the next run tries the push again */ }
    })());
  },
  async fetch() { return new Response("LeadLens scheduler. Nothing to see here.", { status: 404 }); },
};
