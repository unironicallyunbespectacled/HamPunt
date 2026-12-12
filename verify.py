import json, pathlib, re, sys, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
BASE = "http://127.0.0.1:8000"

def req(method, path, body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(
        f"{BASE}{path}", data=data, method=method,
        headers={"Content-Type": "application/json"} if data else {}
    )
    with urllib.request.urlopen(r, timeout=45) as resp:
        assert resp.status == 200, f"HTTP {resp.status}"
        return json.loads(resp.read().decode("utf-8"))

# 1. Catch silent mocks, TODOs, and swallowed exceptions
BAD = re.compile(r"\b(TODO|FIXME|mock_response|dummy_data|fake_response)\b|except[^:]*:\s*pass", re.I)
for p in BACKEND.glob("*.py"):
    if p.name == "probe.py":
        continue
    txt = p.read_text(encoding="utf-8")
    m = BAD.search(txt)
    if m:
        sys.exit(f"FAIL [SCAM/STUB]: Found '{m.group(0)}' in {p.name}")

# 2. Prove deterministic solver math isn't hardcoded (fuzz 5 delays)
sys.path.insert(0, str(BACKEND))
import seed_data, solver
for dom in ("clinic", "tailor"):
    jobs = seed_data.DOMAINS[dom]["jobs"]
    totals = set()
    for d in (15, 27, 43, 60, 85):
        out = solver.compute_cascade(jobs, jobs[1]["id"], d)
        totals.add(sum(x["shift_min"] for x in out["impacted"]))
    assert len(totals) >= 3, f"FAIL [STATIC SOLVER] in {dom}: {totals}"

# 3. Prove live API state for both domains
for dom in ("clinic", "tailor"):
    st = req("GET", f"/api/state?domain={dom}")
    assert len(st["jobs"]) >= 6 and len(st["presets"]) >= 1, f"FAIL [STATE] {dom}"

# 4. Prove REAL live Nebius extraction on an UNSEEN custom string (anti-preset-cheating)
custom = "Tanaka-san's 10:30 root canal hit a snag and needs an extra 42 minutes."
dis = req("POST", "/api/disrupt", {"domain": "clinic", "text": custom})
t = dis["telemetry"]
assert t["latency_ms"] > 30 and t["prompt_tokens"] > 0, f"FAIL [FAKE TELEMETRY]: {t}"
assert 35 <= int(dis["extracted"]["delay_minutes"]) <= 50, f"FAIL [BAD EXTRACTION]: {dis['extracted']}"
assert len(dis["impacted"]) >= 1, "FAIL [NO CASCADE]"

# 5. Prove REAL live Tier-2 bilingual recovery generation (must contain real Japanese)
rec = req("POST", "/api/recover", {"domain": "clinic", "impacted_jobs": dis["impacted"][:2]})
assert rec["telemetry"]["latency_ms"] > 30 and len(rec["notices"]) >= 1, "FAIL [RECOVER]"
jp = rec["notices"][0]["jp_keigo"]
assert re.search(r"[\u3040-\u30ff\u4e00-\u9faf]", jp), f"FAIL [NO JAPANESE]: {jp}"

print("ALL VERIFY CHECKS PASSED!")
print("  Tier-1 Telemetry:", dis["telemetry"])
print("  Tier-2 Telemetry:", rec["telemetry"])
print("  Impacted Count:  ", len(dis["impacted"]), "| Protected Yen:", dis["revenue_protected_yen"])
