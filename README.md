# Hamon (波紋) — Promise-Debt & Domino Recovery Ledger

Hamon models frontline schedules (dental clinics, bespoke tailors) as a resource-dependency & precedence DAG so one unexpected slip immediately reveals its multi-hop cascade, computes a deterministic minimum-pain re-pack, and drafts bilingual (Japanese *keigo* + English) choice-architecture client notices.

## Architecture
- **Tier-1 Extraction (`backend/nebius_router.py`)**: Fast/low-cost Nebius Token Factory model extracts structured disruption deltas (`target_id`, `delay_minutes`, `reason`, `quoted_evidence`) from messy English/Japanese text or voice transcripts.
- **Dependency Graph (`backend/graph_store.py`)**: Neo4j Aura (`neo4j_live`) with exact Cypher-equivalent local DAG parity (`local_graph` when `ALLOW_LOCAL_GRAPH=true`).
- **Deterministic Critical-Path Solver (`backend/solver.py`)**: Pure Python DAG & shared-resource overlap propagation + greedy minimum-pain re-pack. The LLM never computes schedule timestamps.
- **Tier-2 Bilingual Recovery (`backend/nebius_router.py`)**: Escalates to the stronger Nebius model only for impacted/moved clients to generate polite Japanese *keigo* and English recovery notices with two concrete options.
- **Frontend (`frontend/`)**: Artisanal Tokyo Ink Ledger UI (Vite + React + bespoke CSS).

## Quick Start (Windows PowerShell)

### 1. Environment
Copy `.env.example` to `.env` and set `NEBIUS_API_KEY` (plus `NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD` if using Neo4j Aura; otherwise `ALLOW_LOCAL_GRAPH=true` uses the local graph mirror).

### 2. Backend
```powershell
python -m venv .venv
.\.venv\Scripts\pip.exe install -r backend\requirements.txt
.\.venv\Scripts\python.exe backend\probe.py
.\.venv\Scripts\uvicorn.exe main:app --app-dir backend --host 127.0.0.1 --port 8000
```

### 3. Frontend
```powershell
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173`.

## Verification
With the backend running on `http://127.0.0.1:8000`, run the immutable verifier:
```powershell
.\.venv\Scripts\python.exe verify.py
```
