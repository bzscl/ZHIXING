"""Parse department documents and publish a new index revision."""

from hashlib import sha256
from pathlib import Path
import sys
from uuid import uuid4

from sqlalchemy import delete, insert, select

from .chunker import chunk_document
from .embeddings import MODEL, Embedder
from .parser import SUPPORTED_EXTENSIONS, parse_document
from .storage import COLLECTION, DEPARTMENTS, active_index, chunks, connect_vectors, initialize_collection, revision_filter

BATCH_SIZE = 16


def parse_corpus(directory: Path, revision: str, sources: set[str] | None = None):
    for department in DEPARTMENTS:
        for path in sorted((directory / department).rglob("*")):
            if not path.is_file() or path.suffix.lower() not in SUPPORTED_EXTENSIONS:
                continue
            source = path.relative_to(directory).as_posix()
            if sources is not None and source not in sources:
                continue
            document = parse_document(path)
            for chunk in chunk_document(document):
                key = f"{revision}:{source}:{chunk.index}"
                yield {
                    "id": sha256(key.encode()).hexdigest()[:32],
                    "revision": revision,
                    "department": department,
                    "title": path.stem,
                    "source": source,
                    "text": chunk.content,
                    "page_start": chunk.page_start,
                    "page_end": chunk.page_end,
                    "headings": list(chunk.heading_path),
                }, chunk.build_embedding_text(document.filename)


def ingest(engine, uri: str, data: Path, directory: Path, sources: set[str] | None = None):
    revision = uuid4().hex
    parsed = list(parse_corpus(directory, revision, sources))
    if not parsed:
        raise ValueError("文档目录为空，请把文档放入 academic、finance、student 或 graduate 子目录。")

    embedder = Embedder(data)
    client = connect_vectors(uri)
    try:
        initialize_collection(client)
        # Keep the previous snapshot readable until the metadata transaction commits.
        for offset in range(0, len(parsed), BATCH_SIZE):
            batch = parsed[offset:offset + BATCH_SIZE]
            vectors = embedder.encode([text for _, text in batch], "passage")
            client.upsert(COLLECTION, [
                {"id": row["id"], "department": row["department"], "revision": revision, "embedding": vector}
                for (row, _), vector in zip(batch, vectors)
            ])
        client.flush(COLLECTION)

        with engine.begin() as connection:
            previous = connection.execute(select(active_index)).mappings().first()
            connection.execute(delete(chunks))
            connection.execute(insert(chunks), [row for row, _ in parsed])
            connection.execute(delete(active_index))
            connection.execute(insert(active_index).values(
                id=1, revision=revision, embedding=embedder.version,
                collection=COLLECTION, vector_store=uri,
            ))

        if previous and previous["vector_store"] == uri and previous["collection"] == COLLECTION:
            try:
                client.delete(COLLECTION, filter=revision_filter(previous["revision"]))
                client.flush(COLLECTION)
            except Exception:
                print("已发布新索引。旧版本向量清理失败，不会参与新检索。", file=sys.stderr)

        return {
            "documents": len({row["source"] for row, _ in parsed}),
            "chunks": len(parsed),
            "embedding": MODEL,
            "backend": "milvus" if uri.startswith(("http://", "https://")) else "milvus-lite",
        }
    finally:
        client.close()
