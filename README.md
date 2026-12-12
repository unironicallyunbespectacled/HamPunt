# HamPunt

Hackathon repository for the `hamon` cascade-disruption & bilingual recovery service.

## Structure
- `verify.py` — Immutable end-to-end verification script (zero external dependencies). **Never edit `verify.py`.**
- `backend/` — Application backend (`seed_data.py`, `solver.py`, and FastAPI/HTTP server on `127.0.0.1:8000`).

## Verification
Start the backend server on `http://127.0.0.1:8000`, then run:

```powershell
python verify.py
```
