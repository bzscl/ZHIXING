"""Shared SQLite metadata and Milvus collection configuration."""

import json
import os
from pathlib import Path

from dotenv import load_dotenv
from pymilvus import DataType, MilvusClient
from sqlalchemy import Column, Integer, JSON, MetaData, String, Table, Text

from .embeddings import DIMENSION

ROOT = Path(__file__).resolve().parents[1]
load_dotenv(ROOT / ".env")

DEPARTMENTS = ("academic", "finance", "student", "graduate")
COLLECTION = os.getenv("RAG_MILVUS_COLLECTION", "pi_harness_e5_chunks_v1")
metadata = MetaData()

chunks = Table(
    "rag_chunks", metadata,
    Column("id", String(32), primary_key=True),
    Column("revision", String(32), nullable=False, index=True),
    Column("department", String(16), nullable=False),
    Column("title", Text, nullable=False),
    Column("source", Text, nullable=False),
    Column("text", Text, nullable=False),
    Column("page_start", Integer),
    Column("page_end", Integer),
    Column("headings", JSON, nullable=False),
)
active_index = Table(
    "rag_active_index", metadata,
    Column("id", Integer, primary_key=True),
    Column("revision", String(32), nullable=False),
    Column("embedding", Text, nullable=False),
    Column("collection", String(128), nullable=False),
    Column("vector_store", Text, nullable=False),
)


def connect_vectors(uri: str) -> MilvusClient:
    return MilvusClient(uri=uri, token=os.getenv("RAG_MILVUS_TOKEN", ""), timeout=15)


def initialize_collection(client: MilvusClient) -> None:
    if client.has_collection(COLLECTION):
        client.load_collection(COLLECTION)
        return
    schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=False)
    schema.add_field("id", DataType.VARCHAR, is_primary=True, max_length=32)
    schema.add_field("department", DataType.VARCHAR, max_length=16)
    schema.add_field("revision", DataType.VARCHAR, max_length=32)
    schema.add_field("embedding", DataType.FLOAT_VECTOR, dim=DIMENSION)
    indexes = client.prepare_index_params()
    indexes.add_index("embedding", index_type="HNSW", metric_type="COSINE", params={"M": 16, "efConstruction": 200})
    client.create_collection(COLLECTION, schema=schema, index_params=indexes)
    client.load_collection(COLLECTION)


def revision_filter(revision: str) -> str:
    return f"revision == {json.dumps(revision)}"
