"""Two-tier Nebius Token Factory LLM router with live token/cost telemetry."""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from openai import BadRequestError, OpenAI

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"
NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1/"

# USD per 1M tokens (Tier-1 Gemma-3-27B vs Tier-2 Nemotron-3-Ultra-550B / flagship baseline)
TIER_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "fast": (0.10, 0.30),
    "smart": (1.50, 4.50),
}
FLAGSHIP_PRICING_PER_1M: tuple[float, float] = (1.50, 4.50)


def _fmt_hhmm(minutes: int) -> str:
    h, m = divmod(int(minutes), 60)
    return f"{h:02d}:{m:02d}"


def _estimate_cost(prompt_tokens: int, completion_tokens: int, tier: str) -> tuple[float, float]:
    in_rate, out_rate = TIER_PRICING_PER_1M.get(tier, TIER_PRICING_PER_1M["fast"])
    flag_in, flag_out = FLAGSHIP_PRICING_PER_1M

    cost = (prompt_tokens * in_rate + completion_tokens * out_rate) / 1_000_000.0
    flagship_cost = (prompt_tokens * flag_in + completion_tokens * flag_out) / 1_000_000.0
    saved = max(0.0, flagship_cost - cost)
    return round(cost, 6), round(saved, 6)


def _parse_json_safe(content: str) -> Any:
    """Extract JSON from raw LLM output, stripping thinking tags or markdown fences."""
    text = (content or "").strip()
    if not text:
        raise ValueError("Empty LLM response content")

    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE).strip()

    fence_match = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, flags=re.IGNORECASE)
    if fence_match:
        text = fence_match.group(1).strip()

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        obj_start = text.find("{")
        obj_end = text.rfind("}")
        if obj_start != -1 and obj_end > obj_start:
            return json.loads(text[obj_start : obj_end + 1])
        arr_start = text.find("[")
        arr_end = text.rfind("]")
        if arr_start != -1 and arr_end > arr_start:
            return json.loads(text[arr_start : arr_end + 1])
        raise ValueError(f"Could not parse JSON from model output: {text[:240]}")


def _get_client_and_models() -> tuple[OpenAI, str, str]:
    load_dotenv(dotenv_path=ENV_PATH, encoding="utf-8")
    api_key = os.getenv("NEBIUS_API_KEY", "").strip()
    fast_model = os.getenv("NEBIUS_FAST_MODEL", "").strip()
    smart_model = os.getenv("NEBIUS_SMART_MODEL", "").strip()

    if not api_key:
        raise RuntimeError(f"NEBIUS_API_KEY is missing in {ENV_PATH}")
    if not fast_model or not smart_model:
        raise RuntimeError("NEBIUS_FAST_MODEL and NEBIUS_SMART_MODEL must be set in .env")

    client = OpenAI(base_url=NEBIUS_BASE_URL, api_key=api_key, timeout=25.0, max_retries=1)
    return client, fast_model, smart_model


def _call_nebius_json(
    model: str,
    messages: list[dict[str, str]],
    max_tokens: int,
    tier: str,
) -> tuple[Any, dict[str, Any]]:
    client, _, _ = _get_client_and_models()
    t0 = time.perf_counter()

    kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": 0,
        "max_tokens": max_tokens,
        "response_format": {"type": "json_object"},
    }

    try:
        resp = client.chat.completions.create(**kwargs)
    except BadRequestError as exc:
        err_str = str(exc).lower()
        if "response_format" in err_str or "json_object" in err_str or "unsupported" in err_str:
            kwargs.pop("response_format", None)
            resp = client.chat.completions.create(**kwargs)
        else:
            raise

    latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    raw_content = resp.choices[0].message.content or ""
    parsed = _parse_json_safe(raw_content)

    usage = resp.usage
    prompt_tokens = int(usage.prompt_tokens) if usage and usage.prompt_tokens is not None else 0
    completion_tokens = int(usage.completion_tokens) if usage and usage.completion_tokens is not None else 0
    cost_usd, saved_usd = _estimate_cost(prompt_tokens, completion_tokens, tier)

    telemetry = {
        "model": model,
        "latency_ms": latency_ms,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "cost_usd": cost_usd,
        "saved_vs_flagship_usd": saved_usd,
    }
    return parsed, telemetry


def _resolve_job_id(candidate: str, jobs: list[dict[str, Any]]) -> str:
    cand = (candidate or "").strip()
    by_id = {j["id"]: j["id"] for j in jobs}
    if cand in by_id:
        return cand

    lowered = cand.lower()
    for j in jobs:
        if lowered == j["title"].lower() or lowered == j.get("title_jp", "").lower() or lowered == j["client"].lower():
            return j["id"]
    for j in jobs:
        if lowered and (lowered in j["title"].lower() or lowered in j["client"].lower()):
            return j["id"]
    raise ValueError(f"Extracted target_id '{candidate}' did not match any scheduled job")


def extract_disruption(
    text: str,
    jobs: list[dict[str, Any]],
    resource_names: dict[str, str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Tier-1 fast model extraction of target job and delay minutes from JP/EN text."""
    _, fast_model, _ = _get_client_and_models()
    res_map = resource_names or {}

    catalog_lines = []
    for j in jobs:
        res_labels = [res_map.get(r, r) for r in j.get("resources", [])]
        res_str = ", ".join(res_labels) if res_labels else "None"
        catalog_lines.append(
            f"- id={j['id']} | time={_fmt_hhmm(j['start_min'])} | dur={j['duration_min']}m "
            f"| client={j['client']} | title_en={j['title']} | title_jp={j.get('title_jp', '')} "
            f"| resources={res_str}"
        )
    catalog = "\n".join(catalog_lines)

    system_prompt = (
        "You extract operational schedule disruptions from English or Japanese text.\n"
        "If the report names a shared resource, staff member, room, or machine without naming a client, "
        "select the earliest scheduled job in the catalog that uses that resource.\n"
        "Return ONLY valid JSON with exact keys:\n"
        '{"target_id": "<exact job id from catalog>", "delay_minutes": <integer>, '
        '"reason": "<concise English summary>", "quoted_evidence": "<exact substring from input>"}'
    )
    user_prompt = (
        f"Job Catalog:\n{catalog}\n\n"
        f"Disruption Report:\n{text}\n\n"
        "Identify the single disrupted job id and integer delay_minutes."
    )

    parsed, telemetry = _call_nebius_json(
        model=fast_model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        max_tokens=600,
        tier="fast",
    )

    if not isinstance(parsed, dict):
        raise ValueError(f"Expected JSON object from extract_disruption, got {type(parsed).__name__}")

    target_id = _resolve_job_id(str(parsed.get("target_id", "")), jobs)
    raw_delay = parsed.get("delay_minutes")
    if isinstance(raw_delay, str):
        m = re.search(r"\d+", raw_delay)
        delay_minutes = int(m.group(0)) if m else 0
    elif raw_delay is None:
        delay_minutes = 0
    else:
        delay_minutes = int(raw_delay)
    if delay_minutes <= 0:
        raise ValueError(f"Extracted delay_minutes must be positive, got {raw_delay!r}")

    extracted = {
        "target_id": target_id,
        "delay_minutes": delay_minutes,
        "reason": str(parsed.get("reason") or "Schedule disruption reported").strip(),
        "quoted_evidence": str(parsed.get("quoted_evidence") or text[:120]).strip(),
    }
    return extracted, telemetry


def generate_recovery_notices(
    domain: str,
    impacted_jobs: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Tier-2 smart model generation of bilingual keigo + choice-architecture recovery notices."""
    if not impacted_jobs:
        _, _, smart_model = _get_client_and_models()
        return [], {
            "model": smart_model,
            "latency_ms": 0.0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "cost_usd": 0.0,
            "saved_vs_flagship_usd": 0.0,
        }

    _, _, smart_model = _get_client_and_models()
    capped = impacted_jobs[:4]

    job_summaries = [
        {
            "job_id": j.get("id", ""),
            "title": j.get("title", ""),
            "client": j.get("client", ""),
            "old_time": _fmt_hhmm(int(j.get("old_start", 540))),
            "new_time": _fmt_hhmm(int(j.get("new_start", 540))),
            "shift_min": int(j.get("shift_min", 0)),
            "walkout_risk": bool(j.get("walkout_risk", False)),
            **({"action": j["action"]} if j.get("action") else {}),
        }
        for j in capped
    ]

    system_prompt = (
        "You are a bilingual hospitality & operations coordinator in Tokyo.\n"
        "For each impacted client job:\n"
        "- If action is 'repacked_to_slack_gap' or 'moved_to_end_of_day', frame it as a calm, proactive reschedule "
        "to their new zero-wait slot (new_time) so they avoid waiting.\n"
        "- Otherwise, write a polite delay apology and recovery offer for the shifted slot.\n"
        "Write:\n"
        "1) jp_keigo: polite, natural Japanese keigo notice (must use real Japanese characters).\n"
        "2) en_message: clear, warm English explanation.\n"
        "3) options: exactly 2 concrete behavioral choice-architecture options (e.g. confirmed slot at new_time vs. later slot + small goodwill perk).\n"
        'Return ONLY valid JSON: {"notices": [{"job_id": "...", "client": "...", "jp_keigo": "...", "en_message": "...", "options": ["...", "..."]}]}'
    )
    user_prompt = (
        f"Domain: {domain}\n"
        f"Impacted appointments:\n{json.dumps(job_summaries, ensure_ascii=False)}"
    )

    parsed, telemetry = _call_nebius_json(
        model=smart_model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        max_tokens=2800,
        tier="smart",
    )

    raw_notices = parsed.get("notices") if isinstance(parsed, dict) else parsed
    if not isinstance(raw_notices, list):
        raise ValueError("Expected 'notices' list from generate_recovery_notices")

    by_job_id: dict[str, dict[str, Any]] = {}
    for item in raw_notices:
        if isinstance(item, dict) and item.get("job_id"):
            by_job_id[str(item["job_id"])] = item

    notices: list[dict[str, Any]] = []
    for idx, src in enumerate(capped):
        src_id = str(src.get("id", ""))
        item = by_job_id.get(src_id)
        if item is None:
            item = raw_notices[idx] if idx < len(raw_notices) and isinstance(raw_notices[idx], dict) else {}

        jp_keigo = str(item.get("jp_keigo") or "").strip()
        en_message = str(item.get("en_message") or "").strip()
        if not jp_keigo or not re.search(r"[\u3040-\u30ff\u4e00-\u9faf]", jp_keigo):
            raise ValueError(f"Tier-2 notice for {src_id or idx} missing valid Japanese keigo")
        if not en_message:
            raise ValueError(f"Tier-2 notice for {src_id or idx} missing English message")

        opts = item.get("options") if isinstance(item.get("options"), list) else []
        clean_opts = [str(o).strip() for o in opts if str(o).strip()][:2]
        while len(clean_opts) < 2:
            if len(clean_opts) == 0:
                clean_opts.append(f"Priority slot at {_fmt_hhmm(int(src.get('new_start', 540)))}")
            else:
                clean_opts.append("Reschedule to later today with complimentary goodwill service")

        notices.append(
            {
                "job_id": str(item.get("job_id") or src_id),
                "client": str(item.get("client") or src.get("client", "")),
                "jp_keigo": jp_keigo,
                "en_message": en_message,
                "options": clean_opts,
            }
        )

    return notices, telemetry
