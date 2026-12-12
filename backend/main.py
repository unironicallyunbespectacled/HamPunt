"""FastAPI application for Hamon cascade-disruption & bilingual recovery."""

from __future__ import annotations

import copy
from contextlib import asynccontextmanager
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

try:
    from backend import graph_store, nebius_router, seed_data, solver
except ImportError:
    import graph_store
    import nebius_router
    import seed_data
    import solver

STATE: dict[str, dict[str, Any]] = {}
_INITIALIZED = False


def _ensure_initialized() -> None:
    global _INITIALIZED
    if _INITIALIZED:
        return
    store = graph_store.get_graph_store()
    for dom_key, dom_data in seed_data.DOMAINS.items():
        STATE[dom_key] = copy.deepcopy(dom_data)
        store.seed_domain(dom_key, STATE[dom_key])
    _INITIALIZED = True


def _validate_domain(domain: str) -> str:
    _ensure_initialized()
    if domain not in STATE:
        raise HTTPException(status_code=400, detail=f"Unknown domain '{domain}'. Expected one of {list(seed_data.DOMAINS.keys())}.")
    return domain


def _build_state_payload(domain: str) -> dict[str, Any]:
    store = graph_store.get_graph_store()
    dom = STATE[domain]
    return {
        "domain": domain,
        "name_en": dom["name_en"],
        "name_jp": dom["name_jp"],
        "day_start_min": dom["day_start_min"],
        "day_end_min": dom["day_end_min"],
        "graph_backend": store.graph_backend,
        "resources": dom["resources"],
        "jobs": dom["jobs"],
        "presets": dom["presets"],
    }


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _ensure_initialized()
    yield
    graph_store.get_graph_store().close()


app = FastAPI(title="Hamon Cascade Recovery API", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class DisruptRequest(BaseModel):
    domain: str = "clinic"
    text: Optional[str] = None
    preset_id: Optional[str] = None


class RecoverRequest(BaseModel):
    domain: str = "clinic"
    impacted_jobs: list[dict[str, Any]] = Field(default_factory=list)


class ToggleFlexRequest(BaseModel):
    domain: str = "clinic"
    job_id: str


class ApplyHealRequest(BaseModel):
    domain: str = "clinic"
    target_id: str
    delay_minutes: int = 0
    healed_plan: list[dict[str, Any]] = Field(default_factory=list)


class AddJobRequest(BaseModel):
    domain: str = "clinic"
    title: str
    client: str
    start_min: int
    duration_min: int
    revenue_yen: int = 0
    flexible: bool = True
    resources: list[str] = Field(default_factory=list)


@app.get("/api/state")
def get_state(domain: str = Query("clinic")) -> dict[str, Any]:
    dom_key = _validate_domain(domain)
    return _build_state_payload(dom_key)


@app.post("/api/disrupt")
def disrupt_schedule(payload: DisruptRequest) -> dict[str, Any]:
    dom_key = _validate_domain(payload.domain)
    dom = STATE[dom_key]

    resolved_text = (payload.text or "").strip()
    if payload.preset_id:
        preset = next((p for p in dom["presets"] if p["id"] == payload.preset_id), None)
        if preset is None:
            raise HTTPException(status_code=400, detail=f"Unknown preset_id '{payload.preset_id}' for domain '{dom_key}'.")
        resolved_text = preset["text"]

    if not resolved_text:
        raise HTTPException(status_code=400, detail="Either 'text' or 'preset_id' must be provided.")

    res_name_map = {r["id"]: r["name_en"] for r in dom["resources"]}
    try:
        extracted, telemetry = nebius_router.extract_disruption(
            resolved_text,
            dom["jobs"],
            resource_names=res_name_map,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Nebius extraction failed: {exc}") from exc

    store = graph_store.get_graph_store()
    graph_info = store.get_downstream_dependencies(dom_key, extracted["target_id"])

    cascade = solver.compute_cascade(
        jobs=dom["jobs"],
        target_id=extracted["target_id"],
        delay_minutes=extracted["delay_minutes"],
        resource_names=graph_info["resource_names"],
        day_start_min=dom["day_start_min"],
        day_end_min=dom["day_end_min"],
    )

    return {
        "extracted": extracted,
        "impacted": cascade["impacted"],
        "healed_plan": cascade["healed_plan"],
        "total_delay_before": cascade["total_delay_before"],
        "total_delay_after": cascade["total_delay_after"],
        "revenue_at_risk_yen": cascade["revenue_at_risk_yen"],
        "revenue_protected_yen": cascade["revenue_protected_yen"],
        "repacked_count": cascade["repacked_count"],
        "kept_on_time_count": cascade["kept_on_time_count"],
        "graph_backend": graph_info["graph_backend"],
        "graph_edges": graph_info["edges"],
        "reachable_count": len(graph_info["reachable_job_ids"]),
        "telemetry": telemetry,
    }


@app.post("/api/recover")
def recover_notices(payload: RecoverRequest) -> dict[str, Any]:
    dom_key = _validate_domain(payload.domain)
    try:
        notices, telemetry = nebius_router.generate_recovery_notices(dom_key, payload.impacted_jobs)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Nebius recovery generation failed: {exc}") from exc

    return {
        "notices": notices,
        "telemetry": telemetry,
    }


@app.post("/api/reset")
def reset_state(domain: str = Query("clinic")) -> dict[str, Any]:
    dom_key = _validate_domain(domain)
    STATE[dom_key] = copy.deepcopy(seed_data.DOMAINS[dom_key])
    graph_store.get_graph_store().reset_domain(dom_key, STATE[dom_key])
    return _build_state_payload(dom_key)


@app.post("/api/jobs/toggle-flex")
def toggle_job_flex(payload: ToggleFlexRequest) -> dict[str, Any]:
    dom_key = _validate_domain(payload.domain)
    dom = STATE[dom_key]
    job = next((j for j in dom["jobs"] if j["id"] == payload.job_id), None)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{payload.job_id}' not found in '{dom_key}'.")
    job["flexible"] = not bool(job.get("flexible", False))
    graph_store.get_graph_store().seed_domain(dom_key, dom)
    return _build_state_payload(dom_key)


@app.post("/api/apply-heal")
def apply_healed_plan(payload: ApplyHealRequest) -> dict[str, Any]:
    dom_key = _validate_domain(payload.domain)
    dom = STATE[dom_key]
    jobs_by_id = {j["id"]: j for j in dom["jobs"]}

    target_job = jobs_by_id.get(payload.target_id)
    if target_job is None:
        raise HTTPException(status_code=404, detail=f"Target job '{payload.target_id}' not found in '{dom_key}'.")

    extra = max(0, int(payload.delay_minutes))
    if extra > 0:
        target_job["duration_min"] = int(target_job["duration_min"]) + extra

    for item in payload.healed_plan:
        jid = item.get("id")
        if jid in jobs_by_id and item.get("healed_start") is not None:
            jobs_by_id[jid]["start_min"] = int(item["healed_start"])

    dom["jobs"].sort(key=lambda j: (int(j["start_min"]), j["id"]))
    graph_store.get_graph_store().seed_domain(dom_key, dom)
    return _build_state_payload(dom_key)


@app.post("/api/jobs")
def add_custom_job(payload: AddJobRequest) -> dict[str, Any]:
    dom_key = _validate_domain(payload.domain)
    dom = STATE[dom_key]

    title = payload.title.strip()
    client = payload.client.strip()
    valid_res_ids = {r["id"] for r in dom["resources"]}
    resources = [r for r in payload.resources if r in valid_res_ids]

    if not title or not client:
        raise HTTPException(status_code=400, detail="Job 'title' and 'client' must be non-empty.")
    if not resources:
        raise HTTPException(status_code=400, detail="Select at least one valid resource.")
    if int(payload.duration_min) <= 0:
        raise HTTPException(status_code=400, detail="Job 'duration_min' must be positive.")

    existing_ids = {j["id"] for j in dom["jobs"]}
    idx = len(dom["jobs"]) + 1
    new_id = f"{dom_key}_custom_{idx}"
    while new_id in existing_ids:
        idx += 1
        new_id = f"{dom_key}_custom_{idx}"

    dom["jobs"].append(
        {
            "id": new_id,
            "title": title,
            "title_jp": title,
            "client": client,
            "start_min": max(0, int(payload.start_min)),
            "duration_min": int(payload.duration_min),
            "revenue_yen": max(0, int(payload.revenue_yen)),
            "flexible": bool(payload.flexible),
            "resources": resources,
            "precedes": [],
        }
    )
    dom["jobs"].sort(key=lambda j: (int(j["start_min"]), j["id"]))
    graph_store.get_graph_store().seed_domain(dom_key, dom)
    return _build_state_payload(dom_key)
