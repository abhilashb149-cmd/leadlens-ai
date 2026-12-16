import asyncio
import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .config import settings
from .routers import core, intel, leads

log = logging.getLogger("leadlens")


async def _scheduler():
    """Lightweight in-process job loop (TAT escalation, broken-promise detection). No Redis/Celery needed yet."""
    from .db import SessionLocal
    from .services.app_config import get_config
    from .services.followups import refresh_promise_status
    from .services.leads import scan_tat_breaches
    interval = int(os.getenv("LEADLENS_SCHEDULER_SECONDS", "300"))
    while True:
        try:
            with SessionLocal() as db:
                scan_tat_breaches(db, get_config(db))
                refresh_promise_status(db)
                db.commit()
        except Exception:  # never crash the API because of the job loop
            log.exception("scheduled job failed")
        await asyncio.sleep(interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings.validate()
    task = asyncio.create_task(_scheduler()) if os.getenv("LEADLENS_SCHEDULER", "1") == "1" else None
    yield
    if task:
        task.cancel()


app = FastAPI(title="LeadLens.AI API", version="1.0.0", lifespan=lifespan,
              docs_url="/api/docs" if settings.env != "production" else None, openapi_url="/api/openapi.json")
app.add_middleware(CORSMiddleware, allow_origins=[o.strip() for o in settings.cors_origins.split(",") if o.strip()],
                   allow_credentials=False, allow_methods=["*"], allow_headers=["Authorization", "Content-Type"])


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    resp.headers.setdefault("Cache-Control", "no-store")
    return resp


@app.exception_handler(HTTPException)
async def http_error(request: Request, exc: HTTPException):
    return JSONResponse({"error": {"code": exc.status_code, "message": exc.detail}}, status_code=exc.status_code,
                        headers=getattr(exc, "headers", None))


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    errs = [{"field": ".".join(str(x) for x in e["loc"][1:]), "message": e["msg"]} for e in exc.errors()]
    return JSONResponse({"error": {"code": 422, "message": "Validation failed", "details": errs}}, status_code=422)


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception):
    log.exception("Unhandled error on %s", request.url.path)  # details stay in server logs only
    return JSONResponse({"error": {"code": 500, "message": "Internal server error"}}, status_code=500)


for r in (core.router, leads.router, intel.router):
    app.include_router(r)
