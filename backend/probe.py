import json
import os
import re
import sys
import time
from pathlib import Path

from dotenv import load_dotenv
from neo4j import GraphDatabase
from openai import OpenAI

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"

EXCLUDED_MODEL_SUBSTRINGS = (
    "embed",
    "bge-",
    "e5-",
    "rerank",
    "image",
    "flux",
    "sdxl",
    "stable-diffusion",
    "dall-e",
    "audio",
    "whisper",
    "tts",
    "speech",
    "transcrib",
    "video",
    "sora",
    "guard",
    "shield",
    "moderation",
)

NON_PURE_TEXT_SUBSTRINGS = (
    "-vl",
    "vision",
    "r1",
    "thinking",
    "reason",
    "coder",
)


def _extract_param_b(model_id: str) -> float | None:
    """Parse parameter size in billions from a model ID."""
    moe_match = re.search(r"(\d+)x(\d+(?:\.\d+)?)b", model_id, re.IGNORECASE)
    if moe_match:
        return float(moe_match.group(1)) * float(moe_match.group(2))
    single_match = re.search(
        r"(?<![a-z0-9])(\d+(?:\.\d+)?)b(?![a-z0-9])",
        model_id,
        re.IGNORECASE,
    )
    if single_match:
        return float(single_match.group(1))
    return None


def _is_chat_text_model(model_id: str) -> bool:
    lower = model_id.lower()
    return not any(tok in lower for tok in EXCLUDED_MODEL_SUBSTRINGS)


def _is_pure_text_model(model_id: str) -> bool:
    lower = model_id.lower()
    return not any(tok in lower for tok in NON_PURE_TEXT_SUBSTRINGS)


def _pick_fast_model(models: list[str]) -> str:
    def score(model_id: str) -> tuple[int, int, int, int, float, str]:
        lower = model_id.lower()
        size = _extract_param_b(model_id)
        in_range = 0 if (size is not None and 7.0 <= size <= 35.0) else 1
        preferred_family = (
            0 if any(fam in lower for fam in ("qwen", "llama", "gemma")) else 1
        )
        instruct_hint = (
            0 if any(tok in lower for tok in ("instruct", "-it", "chat")) else 1
        )
        pure_text = 0 if _is_pure_text_model(model_id) else 1
        fast_hint = 0 if "-fast" in lower else 1
        # Prefer 8B-32B range when in_range == 0, otherwise smaller models
        size_penalty = abs((size or 999.0) - 14.0) if in_range == 0 else (size or 999.0)
        return (
            in_range,
            preferred_family,
            pure_text,
            instruct_hint,
            fast_hint + size_penalty * 0.01,
            model_id,
        )

    return min(models, key=score)


def _pick_smart_model(models: list[str], fast_model: str) -> str:
    candidates = [m for m in models if m != fast_model] or models

    def score(model_id: str) -> tuple[int, int, int, float, str]:
        lower = model_id.lower()
        size = _extract_param_b(model_id)
        is_70b_plus = (
            0
            if (
                (size is not None and size >= 70.0)
                or "deepseek-v3" in lower
                or "deepseek-r1" in lower
            )
            else 1
        )
        preferred_family = (
            0 if any(fam in lower for fam in ("qwen", "llama", "deepseek")) else 1
        )
        pure_text = 0 if _is_pure_text_model(model_id) else 1
        neg_size = -(size if size is not None else 0.0)
        return (is_70b_plus, preferred_family, pure_text, neg_size, model_id)

    return min(candidates, key=score)


def main() -> None:
    load_dotenv(dotenv_path=ENV_PATH, encoding="utf-8")

    api_key = os.getenv("NEBIUS_API_KEY", "").strip()
    if not api_key:
        print(
            f"ERROR: NEBIUS_API_KEY is missing or empty in {ENV_PATH}",
            file=sys.stderr,
        )
        sys.exit(1)

    client = OpenAI(
        base_url="https://api.tokenfactory.nebius.com/v1/",
        api_key=api_key,
    )

    listed = client.models.list()
    raw_ids = [m.id for m in listed.data]
    chat_models = [m for m in raw_ids if _is_chat_text_model(m)]

    if not chat_models:
        print(f"Raw models: {raw_ids}", file=sys.stderr)
        raise RuntimeError("No chat/instruct text models found from Nebius models.list()")

    fast_model = _pick_fast_model(chat_models)
    smart_model = _pick_smart_model(chat_models, fast_model)

    print(
        f"Models listed: {len(raw_ids)} | Filtered chat/instruct text models: {len(chat_models)}"
    )
    print(f"NEBIUS_FAST_MODEL={fast_model}")
    print(f"NEBIUS_SMART_MODEL={smart_model}")

    prompt = (
        'Extract JSON with keys "actor", "promise", and "deadline" from this sentence: '
        '"Kenji promised to ship the Kyoto warehouse replacement parts by 14:00 JST."'
    )
    t0 = time.perf_counter()
    resp = client.chat.completions.create(
        model=fast_model,
        messages=[
            {
                "role": "system",
                "content": "Return only valid JSON with keys actor, promise, deadline.",
            },
            {"role": "user", "content": prompt},
        ],
        response_format={"type": "json_object"},
        temperature=0,
        max_tokens=150,
    )
    latency_ms = (time.perf_counter() - t0) * 1000.0

    raw_content = resp.choices[0].message.content or ""
    parsed = json.loads(raw_content)
    usage = resp.usage
    prompt_tokens = usage.prompt_tokens if usage else None
    completion_tokens = usage.completion_tokens if usage else None
    total_tokens = usage.total_tokens if usage else None

    print(f"JSON extraction test ({fast_model}): latency={latency_ms:.1f} ms")
    print(f"Extracted JSON: {json.dumps(parsed, ensure_ascii=False)}")
    print(
        f"Token usage: prompt={prompt_tokens}, completion={completion_tokens}, total={total_tokens}"
    )

    neo4j_uri = os.getenv("NEO4J_URI", "").strip()
    if neo4j_uri:
        neo4j_user = os.getenv("NEO4J_USER", "neo4j").strip()
        neo4j_password = os.getenv("NEO4J_PASSWORD", "").strip()
        driver = GraphDatabase.driver(neo4j_uri, auth=(neo4j_user, neo4j_password))
        try:
            with driver.session() as session:
                record = session.run("RETURN 1 AS ok").single()
                if record is None or record["ok"] != 1:
                    raise RuntimeError(f"Unexpected Neo4j RETURN 1 result: {record}")
                print("Neo4j: OK (RETURN 1 -> 1)")
        finally:
            driver.close()
    else:
        print("Neo4j: skipped (ALLOW_LOCAL_GRAPH=true)")


if __name__ == "__main__":
    main()
