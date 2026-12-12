"""Pure deterministic DAG + resource-conflict cascade solver and minimum-pain re-packer."""

from __future__ import annotations

from typing import Any

try:
    from backend.seed_data import DOMAINS as _SEED_DOMAINS
except ImportError:
    from seed_data import DOMAINS as _SEED_DOMAINS


def _default_resource_names() -> dict[str, str]:
    mapping: dict[str, str] = {}
    for dom in _SEED_DOMAINS.values():
        for res in dom.get("resources", []):
            mapping[res["id"]] = res["name_en"]
    return mapping


def _propagate(
    jobs: list[dict[str, Any]],
    target_id: str,
    delay_minutes: int,
    res_names: dict[str, str],
    start_overrides: dict[str, int] | None = None,
) -> tuple[dict[str, int], dict[str, int], dict[str, int | None], dict[str, list[str]]]:
    """Propagate delay across PRECEDES edges and shared-resource overlaps."""
    overrides = start_overrides or {}
    job_map: dict[str, dict[str, Any]] = {}
    orig_idx: dict[str, int] = {}
    orig_start: dict[str, int] = {}
    dur: dict[str, int] = {}
    cur_start: dict[str, int] = {}
    cur_end: dict[str, int] = {}
    hop: dict[str, int | None] = {}
    path: dict[str, list[str]] = {}

    for idx, job in enumerate(jobs):
        jid = job["id"]
        job_map[jid] = job
        orig_idx[jid] = idx
        orig_start[jid] = int(job["start_min"])
        dur[jid] = int(job["duration_min"])
        s = int(overrides[jid]) if jid in overrides else orig_start[jid]
        cur_start[jid] = s
        cur_end[jid] = s + dur[jid] + (max(0, int(delay_minutes)) if jid == target_id else 0)
        hop[jid] = 0 if jid == target_id else None
        path[jid] = [job["title"]] if jid == target_id else []

    if target_id not in job_map:
        raise KeyError(f"Unknown target job id: {target_id}")

    res_sets = {jid: set(job.get("resources", [])) for jid, job in job_map.items()}
    max_passes = len(jobs) * len(jobs) + 10

    for _ in range(max_passes):
        changed = False
        ordered_ids = sorted(job_map.keys(), key=lambda j: (cur_start[j], orig_start[j], orig_idx[j]))

        for a_id in ordered_ids:
            a_job = job_map[a_id]
            a_end = cur_end[a_id]
            a_hop = hop[a_id]

            # 1. Explicit PRECEDES edges
            for b_id in a_job.get("precedes", []):
                if b_id not in job_map:
                    continue
                if not (overrides or a_hop is not None or hop[b_id] is not None):
                    continue
                if a_end > cur_start[b_id]:
                    cur_start[b_id] = a_end
                    cur_end[b_id] = a_end + dur[b_id] + (max(0, int(delay_minutes)) if b_id == target_id else 0)
                    shared = [r for r in a_job.get("resources", []) if r in res_sets[b_id]]
                    connector = res_names.get(shared[0], shared[0]) if shared else "PRECEDES"
                    if a_hop is not None:
                        hop[b_id] = a_hop + 1
                        path[b_id] = path[a_id] + [connector, job_map[b_id]["title"]]
                    else:
                        hop[b_id] = max(1, hop[b_id] or 1)
                        occ_edge = f"{connector} (occupied by {a_job['title']})"
                        if len(path[b_id]) < 2 or path[b_id][-2] != occ_edge:
                            path[b_id] = path[b_id] + [occ_edge, job_map[b_id]["title"]]
                    changed = True

            # 2. Shared resource overlaps
            a_order = (cur_start[a_id], orig_start[a_id], orig_idx[a_id])
            for b_id in ordered_ids:
                if b_id == a_id:
                    continue
                if not (overrides or a_hop is not None or hop[b_id] is not None):
                    continue
                b_order = (cur_start[b_id], orig_start[b_id], orig_idx[b_id])
                if b_order <= a_order:
                    continue
                shared = [r for r in a_job.get("resources", []) if r in res_sets[b_id]]
                if not shared:
                    continue
                if a_end > cur_start[b_id]:
                    cur_start[b_id] = a_end
                    cur_end[b_id] = a_end + dur[b_id] + (max(0, int(delay_minutes)) if b_id == target_id else 0)
                    connector = res_names.get(shared[0], shared[0])
                    if a_hop is not None:
                        hop[b_id] = a_hop + 1
                        path[b_id] = path[a_id] + [connector, job_map[b_id]["title"]]
                    else:
                        hop[b_id] = max(1, hop[b_id] or 1)
                        occ_edge = f"{connector} (occupied by {a_job['title']})"
                        if len(path[b_id]) < 2 or path[b_id][-2] != occ_edge:
                            path[b_id] = path[b_id] + [occ_edge, job_map[b_id]["title"]]
                    changed = True

        if not changed:
            break

    return cur_start, cur_end, hop, path


def _find_candidate_slots(
    job_id: str,
    jobs: list[dict[str, Any]],
    cur_starts: dict[str, int],
    cur_ends: dict[str, int],
    day_end_min: int,
) -> list[int]:
    """Return earliest conflict-free slack-gap slot and end-of-day fallback for job_id."""
    job_map = {j["id"]: j for j in jobs}
    target_job = job_map[job_id]
    dur = int(target_job["duration_min"])
    my_res = set(target_job.get("resources", []))

    min_start = int(target_job["start_min"])
    for other in jobs:
        if job_id in other.get("precedes", []) and other["id"] in cur_ends:
            min_start = max(min_start, cur_ends[other["id"]])

    max_end = day_end_min
    for succ_id in target_job.get("precedes", []):
        if succ_id in cur_starts:
            max_end = min(max_end, cur_starts[succ_id])

    busy_intervals: list[tuple[int, int]] = []
    for other in jobs:
        oid = other["id"]
        if oid == job_id or oid not in cur_starts:
            continue
        if my_res & set(other.get("resources", [])):
            busy_intervals.append((cur_starts[oid], cur_ends[oid]))
    busy_intervals.sort()

    candidates: list[int] = []
    probe = min_start
    for b_start, b_end in busy_intervals:
        if probe + dur <= b_start and probe + dur <= max_end:
            if probe not in candidates:
                candidates.append(probe)
        if probe < b_end:
            probe = b_end

    if probe + dur <= max_end and probe not in candidates:
        candidates.append(probe)

    eod_slot = max(min_start, max((b_end for _, b_end in busy_intervals), default=min_start))
    if eod_slot not in candidates:
        candidates.append(eod_slot)

    return candidates


def compute_cascade(
    jobs: list[dict[str, Any]],
    target_id: str,
    delay_minutes: int,
    resource_names: dict[str, str] | None = None,
    day_start_min: int = 540,
    day_end_min: int = 1080,
) -> dict[str, Any]:
    """Compute baseline cascade propagation and greedy minimum-pain re-pack."""
    del day_start_min  # Reserved for schedule-window extensions.
    res_names = resource_names if resource_names is not None else _default_resource_names()
    delay = max(0, int(delay_minutes))

    job_map = {j["id"]: j for j in jobs}
    orig_start = {j["id"]: int(j["start_min"]) for j in jobs}

    base_starts, _, base_hops, base_paths = _propagate(jobs, target_id, delay, res_names)

    impacted: list[dict[str, Any]] = []
    for j in jobs:
        jid = j["id"]
        if jid == target_id:
            continue
        shift = base_starts[jid] - orig_start[jid]
        if shift > 0 and base_hops[jid] is not None:
            impacted.append(
                {
                    "id": jid,
                    "title": j["title"],
                    "client": j["client"],
                    "old_start": orig_start[jid],
                    "new_start": base_starts[jid],
                    "shift_min": shift,
                    "hop": int(base_hops[jid] or 1),
                    "path": base_paths[jid],
                    "revenue_yen": int(j["revenue_yen"]),
                    "walkout_risk": shift >= 20,
                }
            )

    impacted.sort(key=lambda x: (x["hop"], x["old_start"], x["id"]))

    total_delay_before = sum(x["shift_min"] for x in impacted)
    revenue_at_risk_yen = sum(x["revenue_yen"] for x in impacted if x["walkout_risk"])

    def _score_plan(
        overrides: dict[str, int],
        repacked_ids: set[str],
    ) -> tuple[tuple[int, int, int], dict[str, int], dict[str, int]]:
        starts, ends, _, _ = _propagate(jobs, target_id, delay, res_names, start_overrides=overrides)
        unplanned_delay = 0
        risk_yen = 0
        for j in jobs:
            jid = j["id"]
            if jid == target_id:
                continue
            if jid in repacked_ids:
                overflow = max(0, starts[jid] - overrides[jid])
                unplanned_delay += overflow
                if overflow >= 20:
                    risk_yen += int(j["revenue_yen"])
            else:
                shift = max(0, starts[jid] - orig_start[jid])
                unplanned_delay += shift
                if shift >= 20:
                    risk_yen += int(j["revenue_yen"])
        return (unplanned_delay, risk_yen, len(repacked_ids)), starts, ends

    overrides: dict[str, int] = {}
    repacked_ids: set[str] = set()
    best_score, healed_starts, healed_ends = _score_plan(overrides, repacked_ids)

    flexible_impacted_ids = [x["id"] for x in impacted if job_map[x["id"]].get("flexible", False)]

    while True:
        best_candidate: tuple[tuple[int, int, int], str, int, dict[str, int], dict[str, int]] | None = None
        for fid in flexible_impacted_ids:
            if fid in repacked_ids:
                continue
            jobs_wo_fid = [j for j in jobs if j["id"] != fid]
            overrides_wo_fid = {k: v for k, v in overrides.items() if k != fid}
            starts_wo_fid, ends_wo_fid, _, _ = _propagate(
                jobs_wo_fid,
                target_id,
                delay,
                res_names,
                start_overrides=overrides_wo_fid,
            )
            slots = _find_candidate_slots(fid, jobs, starts_wo_fid, ends_wo_fid, day_end_min)
            for slot in slots:
                trial_overrides = dict(overrides)
                trial_overrides[fid] = slot
                trial_repacked = set(repacked_ids) | {fid}
                trial_score, t_starts, t_ends = _score_plan(trial_overrides, trial_repacked)
                if trial_score[:2] < best_score[:2]:
                    if best_candidate is None or trial_score < best_candidate[0]:
                        best_candidate = (trial_score, fid, slot, t_starts, t_ends)

        if best_candidate is None:
            break
        best_score, chosen_id, chosen_slot, healed_starts, healed_ends = best_candidate
        overrides[chosen_id] = chosen_slot
        repacked_ids.add(chosen_id)

    healed_plan: list[dict[str, Any]] = []
    for item in impacted:
        jid = item["id"]
        h_start = healed_starts[jid]
        dur_j = int(job_map[jid]["duration_min"])
        if jid in repacked_ids:
            shift_after = max(0, h_start - overrides[jid])
            action = "repacked_to_slack_gap" if h_start + dur_j <= day_end_min else "moved_to_end_of_day"
        else:
            shift_after = max(0, h_start - orig_start[jid])
            if shift_after == 0:
                action = "cascade_eliminated"
            elif shift_after < item["shift_min"]:
                action = "delay_reduced"
            else:
                action = "kept_in_queue"

        healed_plan.append(
            {
                "id": jid,
                "title": item["title"],
                "old_start": item["old_start"],
                "healed_start": h_start,
                "shift_min_after": shift_after,
                "action": action,
            }
        )

    total_delay_after = best_score[0]
    risk_yen_after = best_score[1]
    revenue_protected_yen = max(0, revenue_at_risk_yen - risk_yen_after)
    repacked_count = len(repacked_ids)
    kept_on_time_count = sum(1 for h in healed_plan if h["action"] == "cascade_eliminated")

    return {
        "impacted": impacted,
        "healed_plan": healed_plan,
        "total_delay_before": total_delay_before,
        "total_delay_after": total_delay_after,
        "revenue_at_risk_yen": revenue_at_risk_yen,
        "revenue_protected_yen": revenue_protected_yen,
        "repacked_count": repacked_count,
        "kept_on_time_count": kept_on_time_count,
    }
