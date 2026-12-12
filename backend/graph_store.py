"""Graph persistence layer: Neo4j Aura live driver with exact local DAG parity."""

from __future__ import annotations

import copy
import logging
import os
from collections import deque
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from neo4j import GraphDatabase

logger = logging.getLogger("hamon.graph_store")

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"


def _env_truthy(name: str, default: str = "false") -> bool:
    return os.getenv(name, default).strip().lower() in {"1", "true", "yes", "on"}


class GraphStore:
    """Stores job-resource and job-precedence graphs in Neo4j Aura or local memory."""

    def __init__(self) -> None:
        load_dotenv(dotenv_path=ENV_PATH, encoding="utf-8")
        self._driver: Any = None
        self._local_domains: dict[str, dict[str, Any]] = {}
        self.graph_backend: str = "local_graph"

        uri = os.getenv("NEO4J_URI", "").strip()
        user = os.getenv("NEO4J_USER", "neo4j").strip() or "neo4j"
        password = os.getenv("NEO4J_PASSWORD", "").strip()
        allow_local = _env_truthy("ALLOW_LOCAL_GRAPH", "false")

        if not uri:
            self.graph_backend = "local_graph"
            return

        driver = None
        try:
            driver = GraphDatabase.driver(
                uri,
                auth=(user, password),
                connection_timeout=4.0,
                connection_acquisition_timeout=4.0,
            )
            driver.verify_connectivity()
            with driver.session() as session:
                record = session.run("RETURN 1 AS ok").single()
                if record is None or record["ok"] != 1:
                    raise RuntimeError("Neo4j connectivity probe returned unexpected result")
            self._driver = driver
            self.graph_backend = "neo4j_live"
        except Exception as exc:
            if driver is not None:
                driver.close()
            if allow_local:
                logger.warning("Neo4j unreachable (%s); falling back to local_graph", exc)
                self._driver = None
                self.graph_backend = "local_graph"
            else:
                raise RuntimeError(f"Neo4j connection failed and ALLOW_LOCAL_GRAPH is disabled: {exc}") from exc

    def close(self) -> None:
        """Close the Neo4j driver if active."""
        if self._driver is not None:
            self._driver.close()
            self._driver = None

    def seed_domain(self, domain_key: str, domain_data: dict[str, Any]) -> str:
        """Seed resources, jobs, REQUIRES, and PRECEDES edges for a domain."""
        resources = copy.deepcopy(domain_data["resources"])
        jobs = copy.deepcopy(domain_data["jobs"])
        resource_names = {r["id"]: r["name_en"] for r in resources}
        jobs_by_id = {j["id"]: j for j in jobs}

        self._local_domains[domain_key] = {
            "resources": resources,
            "jobs": jobs,
            "jobs_by_id": jobs_by_id,
            "resource_names": resource_names,
        }

        if self.graph_backend == "neo4j_live" and self._driver is not None:
            with self._driver.session() as session:
                session.run(
                    """
                    UNWIND $resources AS r
                    MERGE (res:Resource {id: r.id, domain: $domain})
                    SET res.name_en = r.name_en,
                        res.name_jp = r.name_jp,
                        res.type = r.type
                    """,
                    domain=domain_key,
                    resources=resources,
                )
                session.run(
                    """
                    UNWIND $jobs AS j
                    MERGE (job:Job {id: j.id, domain: $domain})
                    SET job.title = j.title,
                        job.title_jp = j.title_jp,
                        job.client = j.client,
                        job.start_min = j.start_min,
                        job.duration_min = j.duration_min,
                        job.revenue_yen = j.revenue_yen,
                        job.flexible = j.flexible
                    """,
                    domain=domain_key,
                    jobs=jobs,
                )
                requires_rows = [
                    {"job_id": j["id"], "res_id": r_id}
                    for j in jobs
                    for r_id in j.get("resources", [])
                ]
                if requires_rows:
                    session.run(
                        """
                        UNWIND $rows AS row
                        MATCH (j:Job {id: row.job_id, domain: $domain})
                        MATCH (r:Resource {id: row.res_id, domain: $domain})
                        MERGE (j)-[:REQUIRES]->(r)
                        """,
                        domain=domain_key,
                        rows=requires_rows,
                    )
                precedes_rows = [
                    {"from_id": j["id"], "to_id": next_id}
                    for j in jobs
                    for next_id in j.get("precedes", [])
                ]
                if precedes_rows:
                    session.run(
                        """
                        UNWIND $rows AS row
                        MATCH (a:Job {id: row.from_id, domain: $domain})
                        MATCH (b:Job {id: row.to_id, domain: $domain})
                        MERGE (a)-[:PRECEDES]->(b)
                        """,
                        domain=domain_key,
                        rows=precedes_rows,
                    )

        return self.graph_backend

    def reset_domain(self, domain_key: str, domain_data: dict[str, Any]) -> str:
        """Clear and re-seed a domain graph."""
        if self.graph_backend == "neo4j_live" and self._driver is not None:
            with self._driver.session() as session:
                session.run(
                    "MATCH (n {domain: $domain}) DETACH DELETE n",
                    domain=domain_key,
                )
        return self.seed_domain(domain_key, domain_data)

    def get_downstream_dependencies(self, domain_key: str, target_job_id: str) -> dict[str, Any]:
        """Return downstream dependency edges and reachable jobs from target_job_id."""
        domain_cache = self._local_domains.get(domain_key)
        if domain_cache is None:
            raise KeyError(f"Domain '{domain_key}' has not been seeded")

        resource_names: dict[str, str] = domain_cache["resource_names"]

        if self.graph_backend == "neo4j_live" and self._driver is not None:
            with self._driver.session() as session:
                records = session.run(
                    """
                    MATCH (a:Job {domain: $domain})
                    WHERE a.start_min >= $min_start
                    OPTIONAL MATCH (a)-[:PRECEDES]->(p:Job {domain: $domain})
                    WITH a, collect(DISTINCT p.id) AS precedes_ids
                    OPTIONAL MATCH (a)-[:REQUIRES]->(r:Resource {domain: $domain})<-[:REQUIRES]-(b:Job {domain: $domain})
                    WHERE b.id <> a.id AND b.start_min >= a.start_min
                    RETURN a.id AS from_id,
                           precedes_ids AS precedes_ids,
                           collect(DISTINCT {to_id: b.id, resource_id: r.id, resource_name: r.name_en}) AS shared_edges
                    """,
                    domain=domain_key,
                    min_start=domain_cache["jobs_by_id"][target_job_id]["start_min"],
                ).data()

            adj: dict[str, list[dict[str, str]]] = {}
            for rec in records:
                from_id = rec["from_id"]
                adj.setdefault(from_id, [])
                for p_id in rec.get("precedes_ids") or []:
                    if p_id:
                        adj[from_id].append(
                            {
                                "from_id": from_id,
                                "to_id": p_id,
                                "via": "PRECEDES",
                                "edge_type": "PRECEDES",
                            }
                        )
                for se in rec.get("shared_edges") or []:
                    if se.get("to_id"):
                        adj[from_id].append(
                            {
                                "from_id": from_id,
                                "to_id": se["to_id"],
                                "via": se.get("resource_name") or se.get("resource_id") or "Resource",
                                "edge_type": "SHARED_RESOURCE",
                            }
                        )
        else:
            jobs = domain_cache["jobs"]
            adj = {}
            for a in jobs:
                a_id = a["id"]
                adj[a_id] = []
                for p_id in a.get("precedes", []):
                    adj[a_id].append(
                        {
                            "from_id": a_id,
                            "to_id": p_id,
                            "via": "PRECEDES",
                            "edge_type": "PRECEDES",
                        }
                    )
                a_res = set(a.get("resources", []))
                for b in jobs:
                    if b["id"] == a_id or b["start_min"] < a["start_min"]:
                        continue
                    shared = [r for r in a.get("resources", []) if r in set(b.get("resources", [])) and r in a_res]
                    for r_id in shared:
                        adj[a_id].append(
                            {
                                "from_id": a_id,
                                "to_id": b["id"],
                                "via": resource_names.get(r_id, r_id),
                                "edge_type": "SHARED_RESOURCE",
                            }
                        )

        visited: set[str] = {target_job_id}
        queue: deque[str] = deque([target_job_id])
        edges: list[dict[str, str]] = []
        seen_edges: set[tuple[str, str, str]] = set()

        while queue:
            curr = queue.popleft()
            for edge in adj.get(curr, []):
                sig = (edge["from_id"], edge["to_id"], edge["via"])
                if sig not in seen_edges:
                    seen_edges.add(sig)
                    edges.append(edge)
                if edge["to_id"] not in visited:
                    visited.add(edge["to_id"])
                    queue.append(edge["to_id"])

        return {
            "graph_backend": self.graph_backend,
            "target_job_id": target_job_id,
            "edges": edges,
            "reachable_job_ids": [jid for jid in visited if jid != target_job_id],
            "resource_names": dict(resource_names),
        }


_STORE_SINGLETON: GraphStore | None = None


def get_graph_store() -> GraphStore:
    """Return the process-wide GraphStore singleton."""
    global _STORE_SINGLETON
    if _STORE_SINGLETON is None:
        _STORE_SINGLETON = GraphStore()
    return _STORE_SINGLETON
