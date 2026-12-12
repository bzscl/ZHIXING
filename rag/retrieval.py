"""Retrieve evidence for a query from the active department index."""

import json
from pathlib import Path

from sqlalchemy import select

from .embeddings import Embedder
from .storage import COLLECTION, active_index, chunks, connect_vectors, revision_filter


def retrieve(engine, uri: str, data: Path, query: str, department: str, limit: int):
    with engine.connect() as connection:
        current = connection.execute(select(active_index)).mappings().first()
        if not current:
            return {"indexed": False, "evidence": [], "catalog": []}
        revision = current["revision"]
        catalog = connection.execute(
            select(chunks.c.title, chunks.c.department, chunks.c.source)
            .where(chunks.c.revision == revision).distinct().order_by(chunks.c.source)
        ).mappings().all()

    embedder = Embedder(data)
    if (current["embedding"], current["collection"], current["vector_store"]) != (embedder.version, COLLECTION, uri):
        raise ValueError("RAG 的存储或向量配置已变更，请重新入库。")

    expression = revision_filter(revision)
    if department != "all":
        expression += f" and department == {json.dumps(department)}"
    client = connect_vectors(uri)
    try:
        client.load_collection(COLLECTION)
        hits = client.search(
            COLLECTION, data=embedder.encode([query], "query"), anns_field="embedding",
            filter=expression, limit=limit,
            search_params={"metric_type": "COSINE", "params": {"ef": max(32, limit)}},
        )[0]
    finally:
        client.close()

    with engine.connect() as connection:
        rows = connection.execute(select(chunks).where(
            chunks.c.revision == revision, chunks.c.id.in_([hit["id"] for hit in hits]),
        )).mappings().all()
    by_id = {row["id"]: row for row in rows}
    evidence = []
    for hit in hits:
        row = by_id.get(hit["id"])
        if row is not None:
            evidence.append({
                "id": row["id"], "title": row["title"], "department": row["department"],
                "text": row["text"], "source": row["source"], "score": round(hit["distance"], 4),
                "pageStart": row["page_start"], "pageEnd": row["page_end"], "headings": row["headings"],
            })
    return {"indexed": True, "indexRevision": revision, "evidence": evidence, "catalog": [dict(row) for row in catalog]}
