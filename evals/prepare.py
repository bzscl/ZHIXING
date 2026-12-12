"""Build a reproducible, separate index for the official SCAU snapshot."""

import hashlib
import json
import os
from pathlib import Path

from rag.service import ingest, metadata
from sqlalchemy import create_engine

ROOT = Path(__file__).resolve().parents[1]
CORPUS = ROOT / "rag" / "corpus" / "scau"
# The academic-affairs policy in use cites the 2017 rules, while this standalone PDF is the 2010 edition.
EXCLUDED = {"graduate/华南农业大学研究生学籍管理实施细则.pdf"}


def main():
    manifest = json.loads((CORPUS / "sources.json").read_text(encoding="utf-8"))
    sources = {
        item["path"]: item["sha256"]
        for item in manifest["documents"]
        if item["readiness"] == "text" and item["path"] not in EXCLUDED
    }
    for path, expected_hash in sources.items():
        if hashlib.sha256((CORPUS / path).read_bytes()).hexdigest() != expected_hash:
            raise ValueError(f"来源文件与清单版本不符：{path}")

    data = Path(os.environ["RAG_DATA_DIR"])
    data.mkdir(parents=True, exist_ok=True)
    engine = create_engine(os.environ["RAG_DATABASE_URL"])
    try:
        metadata.create_all(engine)
        print(json.dumps(ingest(engine, os.environ["RAG_MILVUS_URI"], data, CORPUS, set(sources)),
                         ensure_ascii=False))
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
