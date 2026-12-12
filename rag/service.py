"""Build and query the Pi Harness document index."""

import argparse
import json
import os
from pathlib import Path
import sys

from sqlalchemy import create_engine

from .indexing import ingest
from .retrieval import retrieve
from .storage import DEPARTMENTS, ROOT, metadata


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    index = actions.add_parser("ingest")
    index.add_argument("--documents", type=Path, default=ROOT / "rag" / "documents")
    search = actions.add_parser("search")
    search.add_argument("--department", choices=[*DEPARTMENTS, "all"], default="all")
    search.add_argument("--limit", type=int, default=4)
    args = parser.parse_args()

    data = Path(os.getenv("RAG_DATA_DIR") or ROOT / "rag" / ".local").resolve()
    data.mkdir(parents=True, exist_ok=True)
    uri = os.getenv("RAG_MILVUS_URI") or str(data / "vectors.db")
    engine = create_engine(os.getenv("RAG_DATABASE_URL") or f"sqlite:///{(data / 'metadata.db').as_posix()}")
    metadata.create_all(engine)

    if args.action == "ingest":
        result = ingest(engine, uri, data, args.documents)
    else:
        request = json.load(sys.stdin)
        result = retrieve(engine, uri, data, request["query"], args.department, args.limit)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
