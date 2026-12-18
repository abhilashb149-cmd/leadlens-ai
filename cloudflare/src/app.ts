// LeadLens API on Cloudflare Pages Functions + D1. Same routes and JSON shapes as the FastAPI backend,
// so the React frontend works unchanged.
import { boardRoutes } from "./routes/board";
import { recordRoutes } from "./routes/records";
import { Db, QueryLimitError } from "./db";
import { HttpError, Router, errorResponse, json } from "./http";
import { coreRoutes } from "./routes/core";
import { followupRoutes } from "./routes/followups";
import { importRoutes } from "./routes/imports";
import { insightRoutes } from "./routes/insights";
import { intelRoutes } from "./routes/intel";
import { leadRoutes } from "./routes/leads";
import { managementRoutes } from "./routes/management";
import { testRoutes } from "./routes/testing";
import { transcriptRoutes } from "./routes/transcripts";
import { iamAuthRoutes } from "./routes/iam_auth";
import { iamAccountRoutes } from "./routes/iam_account";
import { iamAdminRoutes } from "./routes/iam_admin";
import { reqMeta } from "./auth";
import { dataRoutes } from "./routes/datahub";
import { opsRoutes } from "./routes/ops";
import { analyticsRoutes } from "./routes/analytics";

export async function handleApi(req: Request, env: Env): Promise<Response> {
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > 26 * 1024 * 1024) return errorResponse(new HttpError(413, "Request too large"));
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  for (let attempt = 0; ; attempt++) {
    const db = new Db(env.DB);
    db.env = env;
    db.meta = reqMeta(req, (req as any).cf);
    const r = new Router();
    iamAuthRoutes(r, db);
    iamAccountRoutes(r, db);
    iamAdminRoutes(r, db);
    coreRoutes(r, db);
    boardRoutes(r, db);
    leadRoutes(r, db);
    recordRoutes(r, db);
    followupRoutes(r, db);
    intelRoutes(r, db);
    importRoutes(r, db);
    transcriptRoutes(r, db);
    managementRoutes(r, db);
    insightRoutes(r, db);
    dataRoutes(r, db);
    opsRoutes(r, db);
    analyticsRoutes(r, db);
    if (env.LEADLENS_TEST_MODE === "1") testRoutes(r, db);  // local test runs only; never set in deployed envs
    try {
      const t0 = Date.now();
      const rq = new Request(req.url, { method: req.method, headers: req.headers, body });
      const res = await r.handle({ req: rq, url: new URL(req.url), env, ip: req.headers.get("CF-Connecting-IP") });
      await db.commit();  // all writes of the request, atomically
      if (env.LEADLENS_TEST_MODE === "1") {
        res.headers.set("X-D1-Queries", String(db.queries));
        res.headers.set("X-CPU-Approx", String(Date.now() - t0 - db.ioMs));
      }
      return res;
    } catch (e) {
      // Two requests allocated the same new id: nothing was committed, so run the request again.
      if (attempt < 2 && /UNIQUE constraint failed: \w+\.id\b/.test(String((e as Error)?.message))) continue;
      if (e instanceof QueryLimitError) console.error(e.message, new URL(req.url).pathname);
      return errorResponse(e);
    }
  }
}

export { json };
