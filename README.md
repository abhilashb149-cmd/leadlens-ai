# LeadLens.AI

**See Every Lead. Understand Every Conversation. Improve Every Conversion.**

Standalone lead engagement and conversion intelligence platform for B2C EdTech sales teams. It does not connect to or modify any other application.

- Product requirements: [LEADLENS_PRODUCT_SPEC.md](LEADLENS_PRODUCT_SPEC.md)
- Progress, test status and next steps: [PROJECT_STATUS.md](PROJECT_STATUS.md)
- Architecture, security and costs: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Operations (deploy, backup, restore, rollback): [docs/OPERATIONS.md](docs/OPERATIONS.md)
- User acceptance checklist: [docs/UAT_CHECKLIST.md](docs/UAT_CHECKLIST.md)

## Stack (all free, open source)
FastAPI + SQLAlchemy 2 + Alembic + PostgreSQL 16 · React 19 + TypeScript + Vite · bcrypt + JWT · rule-based, evidence-first intelligence engine with a pluggable provider interface (optional local model only; no third-party AI).

## Run locally (development)
```bash
# backend
cd backend
python -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt
export LEADLENS_DATABASE_URL=postgresql+psycopg://leadlens:leadlens@localhost:5432/leadlens
alembic upgrade head
python -m app.cli create-admin --email you@company.com --name "Your Name"   # exactly one Admin
python -m app.cli seed-demo      # optional synthetic demo data
uvicorn app.main:app --reload --port 8000

# frontend (second terminal)
cd frontend && npm install && npm run dev   # http://localhost:5173 (proxies /api to :8000)
```

## Run with Docker (self-hosted, $0 software cost)
```bash
cp .env.example .env    # set POSTGRES_PASSWORD and LEADLENS_JWT_SECRET (openssl rand -hex 32)
docker compose up -d --build
docker compose exec api python -m app.cli create-admin --email you@company.com --name "Your Name"
# open http://localhost:8080
```

## Tests
```bash
cd backend && pytest -q                                   # SQLite (fast)
LEADLENS_DATABASE_URL=postgresql+psycopg://...test pytest -q   # PostgreSQL
python ../e2e/smoke_test.py                               # browser smoke test (needs running app + seed-demo + Chrome)
```

## Hosted demo (no server)
`npm run build:demo` (in `frontend/`) builds a single self-contained HTML file in `frontend/dist-demo/` that runs entirely in the browser: a snapshot of the real backend's responses for synthetic demo data (`demo/build_snapshot.py`) plus in-browser CSV/XLSX parsing and validation for the Data Control Centre. Rebuild the snapshot with `cd backend && python ../demo/build_snapshot.py`. The production build never includes demo code or data.
