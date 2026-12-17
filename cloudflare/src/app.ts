// LeadLens API on Cloudflare Pages Functions + D1. Same routes and JSON shapes as the FastAPI backend,
// so the React frontend works unchanged.
import { Db } from "./db";
import { HttpError, Router, errorResponse, json } from "./http";
import { coreRoutes } from "./routes/core";
import { followupRoutes } from "./routes/followups";
import { leadRoutes } from "./routes/leads";
import { testRoutes } from "./routes/testing";

export async function handleApi(req: Request, env: Env): Promise<Response> {
  const db = new Db(env.DB);
  const r = new Router();
  coreRoutes(r, db);
  leadRoutes(r, db);
  followupRoutes(r, db);
  if (env.LEADLENS_TEST_MODE === "1") testRoutes(r, db);  // local test runs only; never set in deployed envs
  try {
    const url = new URL(req.url);
    const ip = req.headers.get("CF-Connecting-IP");
    const len = Number(req.headers.get("Content-Length") || 0);
    if (len > 26 * 1024 * 1024) throw new HttpError(413, "Request too large");
    return await r.handle({ req, url, env, ip });
  } catch (e) {
    return errorResponse(e);
  }
}

export { json };
